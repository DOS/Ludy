// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic Vietnamese SME starter contract drafter and A4 PDF renderer for Ludy eSign Slice 4f (#3822).
// Generates clean Unicode Vietnamese/bilingual A4 PDFs offline with zero AI required, formats monetary decimal strings
// without floating-point arithmetic, neutralizes `{{` / `}}` in all user and AI inputs, and embeds genuine
// `{{signature, r1}}`, `{{date, r1}}`, `{{signature, r2}}`, `{{date, r2}}` tags in the signature block only.
import { createHash } from 'node:crypto';
import {
  SIGN_DYNAMIC_REFLOW_STARTER_KINDS,
  type SignContractClauseItem,
  type SignContractCurrency,
  type SignContractDraftVariables,
  type SignDirectIntakeField,
  type SignDynamicReflowStarterKind,
  type SignFollowupRelationshipKind,
  type SignFollowupTemplateKind,
  type SignStarterCatalogItem,
  type SignStarterTemplateKind,
  type SignTemplateStarterConfig,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { signContractFonts, type SignPdfFontSet, type SignPdfFontWeight } from './pdf/fonts.ts';
import {
  SIGN_PDF_A4_HEIGHT,
  SIGN_PDF_A4_WIDTH,
  SignPdfDocument,
  type SignPdfPage,
  type SignPdfRgb,
} from './pdf/writer.ts';

export interface StarterTemplateMeta {
  readonly kind: SignStarterTemplateKind;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly headingVi: string;
  readonly headingEn: string;
  readonly partyARoleVi: string;
  readonly partyBRoleVi: string;
  readonly requiresValue: boolean;
}

export const STARTER_CONTRACT_TEMPLATES: Readonly<Record<SignStarterTemplateKind, StarterTemplateMeta>> = {
  service_agreement: {
    kind: 'service_agreement',
    labelVi: 'Hợp đồng dịch vụ',
    labelEn: 'Service Agreement',
    headingVi: 'HỢP ĐỒNG CUNG CẤP DỊCH VỤ',
    headingEn: 'SERVICE AGREEMENT',
    partyARoleVi: 'BÊN A (Bên thuê dịch vụ / Client)',
    partyBRoleVi: 'BÊN B (Bên cung cấp dịch vụ / Provider)',
    requiresValue: true,
  },
  office_house_lease: {
    kind: 'office_house_lease',
    labelVi: 'Hợp đồng thuê văn phòng / nhà ở',
    labelEn: 'Office & House Lease Agreement',
    headingVi: 'HỢP ĐỒNG THUÊ VĂN PHÒNG / NHÀ Ở',
    headingEn: 'OFFICE & HOUSE LEASE AGREEMENT',
    partyARoleVi: 'BÊN A (Bên cho thuê / Lessor)',
    partyBRoleVi: 'BÊN B (Bên thuê / Lessee)',
    requiresValue: true,
  },
  nda_mutual: {
    kind: 'nda_mutual',
    labelVi: 'NDA 2 chiều',
    labelEn: 'Mutual NDA',
    headingVi: 'THỎA THUẬN BẢO MẬT HAI CHIỀU',
    headingEn: 'MUTUAL NON-DISCLOSURE AGREEMENT',
    partyARoleVi: 'BÊN A (Bên tiết lộ / Bên nhận thông tin)',
    partyBRoleVi: 'BÊN B (Bên nhận / Bên tiết lộ thông tin)',
    requiresValue: false,
  },
  acceptance_minutes: {
    kind: 'acceptance_minutes',
    labelVi: 'Biên bản nghiệm thu',
    labelEn: 'Acceptance Minutes',
    headingVi: 'BIÊN BẢN NGHIỆM THU BÀN GIAO CÔNG VIỆC',
    headingEn: 'WORK ACCEPTANCE MINUTES',
    partyARoleVi: 'BÊN A (Bên nghiệm thu / Client)',
    partyBRoleVi: 'BÊN B (Bên bàn giao / Contractor)',
    requiresValue: true,
  },
  liquidation_minutes: {
    kind: 'liquidation_minutes',
    labelVi: 'Biên bản thanh lý',
    labelEn: 'Liquidation Minutes',
    headingVi: 'BIÊN BẢN THANH LÝ HỢP ĐỒNG',
    headingEn: 'CONTRACT LIQUIDATION MINUTES',
    partyARoleVi: 'BÊN A (Bên giao / Party A)',
    partyBRoleVi: 'BÊN B (Bên nhận / Party B)',
    requiresValue: true,
  },
  freelancer_contract: {
    kind: 'freelancer_contract',
    labelVi: 'Hợp đồng cộng tác viên',
    labelEn: 'Freelancer Contract',
    headingVi: 'HỢP ĐỒNG CỘNG TÁC VIÊN DỊCH VỤ',
    headingEn: 'INDEPENDENT FREELANCER CONTRACT',
    partyARoleVi: 'BÊN A (Doanh nghiệp thuê khoán / Company)',
    partyBRoleVi: 'BÊN B (Cộng tác viên độc lập / Freelancer)',
    requiresValue: true,
  },
  goods_purchase: {
    kind: 'goods_purchase',
    labelVi: 'Hợp đồng mua bán hàng hóa',
    labelEn: 'Goods Purchase Agreement',
    headingVi: 'HỢP ĐỒNG MUA BÁN HÀNG HÓA',
    headingEn: 'GOODS PURCHASE AGREEMENT',
    partyARoleVi: 'BÊN A (Bên mua / Buyer)',
    partyBRoleVi: 'BÊN B (Bên bán / Seller)',
    requiresValue: true,
  },
  business_cooperation: {
    kind: 'business_cooperation',
    labelVi: 'Hợp đồng hợp tác kinh doanh / đại lý',
    labelEn: 'Business Cooperation & Agency Agreement',
    headingVi: 'HỢP ĐỒNG HỢP TÁC KINH DOANH / ĐẠI LÝ',
    headingEn: 'BUSINESS COOPERATION & AGENCY AGREEMENT',
    partyARoleVi: 'BÊN A (Bên giao đại lý / Đối tác A)',
    partyBRoleVi: 'BÊN B (Bên đại lý / Đối tác B)',
    requiresValue: true,
  },
  combined_acceptance_liquidation: {
    kind: 'combined_acceptance_liquidation',
    labelVi: 'Biên bản nghiệm thu & thanh lý gộp',
    labelEn: 'Combined Acceptance & Liquidation Minutes',
    headingVi: 'BIÊN BẢN NGHIỆM THU VÀ THANH LÝ HỢP ĐỒNG',
    headingEn: 'COMBINED ACCEPTANCE & LIQUIDATION MINUTES',
    partyARoleVi: 'BÊN A (Bên nghiệm thu / Client)',
    partyBRoleVi: 'BÊN B (Bên bàn giao / Contractor)',
    requiresValue: true,
  },
  internal_advance_request: {
    kind: 'internal_advance_request',
    labelVi: 'Đề nghị tạm ứng / thanh toán nội bộ',
    labelEn: 'Internal Advance / Expense Approval',
    headingVi: 'ĐỀ NGHỊ TẠM ỨNG / THANH TOÁN NỘI BỘ',
    headingEn: 'INTERNAL ADVANCE & EXPENSE APPROVAL',
    partyARoleVi: 'BÊN A (Người phê duyệt / Company Approver)',
    partyBRoleVi: 'BÊN B (Người đề nghị / Employee)',
    requiresValue: true,
  },
  employee_asset_handover: {
    kind: 'employee_asset_handover',
    labelVi: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    labelEn: 'Employee Asset Handover Minute',
    headingVi: 'BIÊN BẢN BÀN GIAO TÀI SẢN VÀ THIẾT BỊ NHÂN VIÊN',
    headingEn: 'EMPLOYEE ASSET & EQUIPMENT HANDOVER MINUTE',
    partyARoleVi: 'BÊN A (Bên giao tài sản / Company)',
    partyBRoleVi: 'BÊN B (Bên nhận tài sản / Employee)',
    requiresValue: false,
  },
  internal_employee_nda: {
    kind: 'internal_employee_nda',
    labelVi: 'Cam kết bảo mật thông tin nhân sự',
    labelEn: 'Internal Employee NDA',
    headingVi: 'CAM KẾT BẢO MẬT THÔNG TIN NHÂN SỰ',
    headingEn: 'INTERNAL EMPLOYEE NON-DISCLOSURE AGREEMENT',
    partyARoleVi: 'BÊN A (Công ty / Employer)',
    partyBRoleVi: 'BÊN B (Nhân sự cam kết / Employee)',
    requiresValue: false,
  },
  company_handbook_ack: {
    kind: 'company_handbook_ack',
    labelVi: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    labelEn: 'Company Handbook / Policy Acknowledgement',
    headingVi: 'XÁC NHẬN ĐÃ ĐỌC VÀ TUÂN THỦ NỘI QUY CÔNG TY',
    headingEn: 'COMPANY HANDBOOK & POLICY ACKNOWLEDGEMENT',
    partyARoleVi: 'BÊN A (Công ty / Employer)',
    partyBRoleVi: 'BÊN B (Nhân viên xác nhận / Employee)',
    requiresValue: false,
  },
  internal_signing_auth: {
    kind: 'internal_signing_auth',
    labelVi: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    labelEn: 'Time-Bounded Internal Signing Authorization',
    headingVi: 'GIẤY ỦY QUYỀN KÝ DUYỆT NỘI BỘ CÓ THỜI HẠN',
    headingEn: 'TIME-BOUNDED INTERNAL SIGNING AUTHORIZATION',
    partyARoleVi: 'BÊN A (Người ủy quyền / Legal Representative)',
    partyBRoleVi: 'BÊN B (Nhân sự được ủy quyền / Authorized Employee)',
    requiresValue: false,
  },
};

export const STARTER_TEMPLATE_CATALOG: readonly SignStarterCatalogItem[] = [
  {
    kind: 'service_agreement',
    category: 'commercial',
    labelVi: 'Hợp đồng dịch vụ',
    labelEn: 'Service Agreement',
    descriptionVi: 'Mẫu hợp đồng cung cấp dịch vụ B2B chuẩn Bộ luật Dân sự 2015, có phạm vi, phí dịch vụ và điều khoản nghiệm thu.',
    descriptionEn: 'Standard B2B service agreement under Vietnam Civil Code 2015 with scope, fees, and acceptance terms.',
    estimatedMinutes: 3,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 1,
  },
  {
    kind: 'office_house_lease',
    category: 'lease',
    labelVi: 'Hợp đồng thuê văn phòng / nhà ở',
    labelEn: 'Office & House Lease Agreement',
    descriptionVi: 'Mẫu hợp đồng thuê mặt bằng văn phòng hoặc nhà ở theo Bộ luật Dân sự 2015, gồm đặt cọc, tiền thuê, điện nước và báo trước.',
    descriptionEn: 'Office or residential lease agreement under Vietnam Civil Code 2015 covering deposit, rent, utilities, and early notice.',
    estimatedMinutes: 4,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 2,
  },
  {
    kind: 'nda_mutual',
    category: 'confidentiality',
    labelVi: 'NDA 2 chiều',
    labelEn: 'Mutual NDA',
    descriptionVi: 'Thỏa thuận bảo mật thông tin hai chiều khi trao đổi báo giá, tài liệu kỹ thuật hoặc hợp tác kinh doanh.',
    descriptionEn: 'Mutual non-disclosure agreement for protecting quotes, technical docs, and business discussions.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 3,
  },
  {
    kind: 'acceptance_minutes',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu',
    labelEn: 'Acceptance Minutes',
    descriptionVi: 'Biên bản xác nhận bàn giao và nghiệm thu khối lượng công việc làm căn cứ xuất hóa đơn và thanh toán.',
    descriptionEn: 'Work handover and acceptance minutes supporting invoicing and payment settlement.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 4,
  },
  {
    kind: 'liquidation_minutes',
    category: 'handover',
    labelVi: 'Biên bản thanh lý',
    labelEn: 'Liquidation Minutes',
    descriptionVi: 'Biên bản chốt công nợ, quyết toán tài chính và chấm dứt hợp đồng sau khi hoàn thành nghĩa vụ.',
    descriptionEn: 'Contract settlement and liquidation minutes confirming final balance and closure.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 5,
  },
  {
    kind: 'freelancer_contract',
    category: 'freelance',
    labelVi: 'Hợp đồng cộng tác viên',
    labelEn: 'Freelancer Contract',
    descriptionVi: 'Hợp đồng dịch vụ giao khoán cho cộng tác viên độc lập, nêu rõ bàn giao sản phẩm và khấu trừ thuế TNCN.',
    descriptionEn: 'Independent contractor agreement with deliverables, IP handover, and Vietnam PIT withholding.',
    estimatedMinutes: 3,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 6,
  },
  {
    kind: 'goods_purchase',
    category: 'commercial',
    labelVi: 'Hợp đồng mua bán hàng hóa',
    labelEn: 'Goods Purchase Agreement',
    descriptionVi: 'Hợp đồng mua bán hàng hóa chuẩn Luật Thương mại 2005: danh mục hàng, giao nhận, giá trị, thuế GTGT/hóa đơn điện tử và bảo hành.',
    descriptionEn: 'Goods purchase contract under Vietnam Commercial Law 2005 covering goods list, delivery, price + VAT/e-invoice, warranty, and payment.',
    estimatedMinutes: 3,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 7,
  },
  {
    kind: 'business_cooperation',
    category: 'commercial',
    labelVi: 'Hợp đồng hợp tác kinh doanh / đại lý',
    labelEn: 'Business Cooperation & Agency Agreement',
    descriptionVi: 'Hợp đồng hợp tác kinh doanh hoặc đại lý theo Bộ luật Dân sự 2015 và Luật Thương mại 2005: phạm vi, chia doanh thu/hoa hồng, đối soát và chấm dứt.',
    descriptionEn: 'Business cooperation or agency contract under Civil Code 2015 & Commercial Law 2005 covering scope, revenue/commission split, settlement cycle, and termination.',
    estimatedMinutes: 4,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 8,
  },
  {
    kind: 'combined_acceptance_liquidation',
    category: 'handover',
    labelVi: 'Biên bản nghiệm thu & thanh lý gộp',
    labelEn: 'Combined Acceptance & Liquidation Minutes',
    descriptionVi: 'Biên bản 1 trang gộp nghiệm thu bàn giao và thanh lý quyết toán: số hợp đồng gốc, ngày nghiệm thu, số tiền quyết toán và hóa đơn GTGT.',
    descriptionEn: 'One-page combined handover and final settlement minutes with contract ref, acceptance date, final payable amount, and VAT invoice confirmation.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 9,
  },
  {
    kind: 'internal_advance_request',
    category: 'internal_team',
    labelVi: 'Đề nghị tạm ứng / thanh toán nội bộ',
    labelEn: 'Internal Advance / Expense Approval',
    descriptionVi: 'Phiếu đề nghị tạm ứng công tác phí hoặc thanh toán chi phí nội bộ cho nhân viên kèm hạn hoàn ứng và chữ ký duyệt.',
    descriptionEn: 'Internal employee advance or expense reimbursement request with purpose, amount, settlement deadline, and approval fields.',
    estimatedMinutes: 2,
    requiresValue: true,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 10,
  },
  {
    kind: 'employee_asset_handover',
    category: 'internal_team',
    labelVi: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    labelEn: 'Employee Asset Handover Minute',
    descriptionVi: 'Biên bản bàn giao máy tính, điện thoại, thẻ ra vào và thiết bị làm việc cho nhân viên kèm trách nhiệm bảo quản, hoàn trả.',
    descriptionEn: 'Documents company laptop, phone, badge, or equipment issued to an employee with condition and return terms.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 11,
  },
  {
    kind: 'internal_employee_nda',
    category: 'internal_team',
    labelVi: 'Cam kết bảo mật thông tin nhân sự',
    labelEn: 'Internal Employee NDA',
    descriptionVi: 'Cam kết bảo mật dữ liệu khách hàng, bảng giá, mã nguồn và tài liệu nội bộ dành cho nhân viên theo Bộ luật Lao động 2019.',
    descriptionEn: 'Internal employee NDA protecting customer lists, pricing, source code, and internal trade secrets.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 12,
  },
  {
    kind: 'company_handbook_ack',
    category: 'internal_team',
    labelVi: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    labelEn: 'Company Handbook / Policy Acknowledgement',
    descriptionVi: 'Biên bản xác nhận nhân viên đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy công ty và chính sách bảo mật.',
    descriptionEn: 'Confirms the employee received, read, and agrees to comply with the company handbook and internal policies.',
    estimatedMinutes: 1,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 13,
  },
  {
    kind: 'internal_signing_auth',
    category: 'internal_team',
    labelVi: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    labelEn: 'Time-Bounded Internal Signing Authorization',
    descriptionVi: 'Ủy quyền nội bộ có thời hạn và hạn mức rõ ràng để quản lý hoặc kế toán thay mặt ký duyệt chứng từ khi Giám đốc đi công tác.',
    descriptionEn: 'Time-bounded internal signing authorization with clear scope and approval cap for managers or accountants.',
    estimatedMinutes: 2,
    requiresValue: false,
    defaultRolesCount: 2,
    defaultFieldsCount: 6,
    featuredOrder: 14,
  },
];

export interface StarterCrmContactContext {
  readonly name: string;
  readonly companyName?: string | null | undefined;
  readonly taxCode?: string | null | undefined;
  readonly address?: string | null | undefined;
  readonly email?: string | null | undefined;
}

export interface DeterministicStarterVariablesInput {
  readonly kind: SignStarterTemplateKind;
  readonly orgName?: string | null | undefined;
  readonly orgTaxCode?: string | null | undefined;
  readonly orgAddress?: string | null | undefined;
  readonly orgRepresentative?: string | null | undefined;
  readonly crmContact?: StarterCrmContactContext | null | undefined;
  readonly todayIso?: string | null | undefined;
}

const DEFAULT_STARTER_SCOPE_VI: Readonly<Record<SignStarterTemplateKind, string>> = {
  service_agreement: 'Cung cấp dịch vụ chuyên môn theo báo giá và lịch bàn giao đã thống nhất giữa hai bên.',
  office_house_lease: 'Cho thuê mặt bằng văn phòng / nhà ở để làm việc và kinh doanh hợp pháp theo hiện trạng bàn giao.',
  nda_mutual: 'Trao đổi thông tin kinh doanh, tài liệu kỹ thuật và báo giá phục vụ đánh giá cơ hội hợp tác giữa hai bên.',
  acceptance_minutes: 'Nghiệm thu toàn bộ hạng mục công việc và sản phẩm bàn giao đạt chất lượng theo hợp đồng đã ký.',
  liquidation_minutes: 'Đối chiếu hoàn tất nghĩa vụ bàn giao, quyết toán công nợ và thanh lý hợp đồng giữa hai bên.',
  freelancer_contract: 'Thực hiện độc lập các đầu việc chuyên môn theo mô tả công việc và tiến độ bàn giao đã thỏa thuận.',
  goods_purchase: 'Mua bán, cung ứng hàng hóa đúng chủng loại, số lượng, chất lượng và lịch giao nhận theo đơn đặt hàng giữa hai bên.',
  business_cooperation: 'Hợp tác kinh doanh, phân phối sản phẩm hoặc làm đại lý thương mại, phân chia doanh thu/hoa hồng và đối soát định kỳ giữa hai bên.',
  combined_acceptance_liquidation: 'Nghiệm thu hoàn tất hạng mục bàn giao theo hợp đồng gốc, chốt số tiền quyết toán kèm hóa đơn GTGT và thanh lý hợp đồng.',
  internal_advance_request: 'Đề nghị tạm ứng công tác phí hoặc thanh toán chi phí vận hành nội bộ, cam kết hoàn ứng và nộp đủ chứng từ kế toán đúng hạn.',
  employee_asset_handover: 'Bàn giao máy tính làm việc, phụ kiện và thẻ ra vào cho nhân viên sử dụng phục vụ công việc và hoàn trả nguyên trạng khi kết thúc.',
  internal_employee_nda: 'Cam kết bảo mật danh sách khách hàng, bảng giá, mã nguồn, tài liệu kỹ thuật và thông tin tài chính nội bộ của doanh nghiệp.',
  company_handbook_ack: 'Xác nhận đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy lao động, chính sách làm việc và quy định bảo mật của công ty.',
  internal_signing_auth: 'Ủy quyền ký duyệt phiếu chi nội bộ, biên bản bàn giao và đơn đặt hàng trong phạm vi và thời hạn xác định.',
};

export function addMonthsToIsoDate(isoDate: string, months: number): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  const targetMonthIndex = month - 1 + months;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  const target = new Date(Date.UTC(targetYear, normalizedMonth, clampedDay));
  if (Number.isNaN(target.getTime())) return null;
  return target.toISOString().slice(0, 10);
}

const INTERNAL_TEAM_KINDS: ReadonlySet<SignStarterTemplateKind> = new Set([
  'internal_advance_request',
  'employee_asset_handover',
  'internal_employee_nda',
  'company_handbook_ack',
  'internal_signing_auth',
]);

export function buildDeterministicStarterVariables(
  input: DeterministicStarterVariablesInput,
): SignContractDraftVariables {
  const todayIso =
    input.todayIso && /^\d{4}-\d{2}-\d{2}$/.test(input.todayIso.trim())
      ? input.todayIso.trim()
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());

  const orgNameClean = input.orgName ? neutralizeContractInputText(input.orgName) : '';
  const orgTaxCodeClean = input.orgTaxCode ? neutralizeContractInputText(input.orgTaxCode) : null;
  const orgAddressClean = input.orgAddress ? neutralizeContractInputText(input.orgAddress) : null;
  const orgRepClean = input.orgRepresentative ? neutralizeContractInputText(input.orgRepresentative) : null;

  const contactNameClean = input.crmContact?.name ? neutralizeContractInputText(input.crmContact.name) : '';
  const contactCompanyClean = input.crmContact?.companyName
    ? neutralizeContractInputText(input.crmContact.companyName)
    : '';
  const defaultPartyBFallback = INTERNAL_TEAM_KINDS.has(input.kind)
    ? 'Nhân viên (Bên B)'
    : 'Đối tác / Khách hàng (Bên B)';
  const partyBName = contactCompanyClean || contactNameClean || defaultPartyBFallback;
  const partyBRep = contactCompanyClean && contactNameClean ? contactNameClean : null;
  const partyBTaxCode = input.crmContact?.taxCode ? neutralizeContractInputText(input.crmContact.taxCode) : null;
  const partyBAddress = input.crmContact?.address ? neutralizeContractInputText(input.crmContact.address) : null;

  const defaultExpiryMonths =
    input.kind === 'office_house_lease' || input.kind === 'business_cooperation'
      ? 12
      : input.kind === 'acceptance_minutes' ||
          input.kind === 'liquidation_minutes' ||
          input.kind === 'combined_acceptance_liquidation' ||
          input.kind === 'internal_advance_request' ||
          input.kind === 'employee_asset_handover' ||
          input.kind === 'internal_employee_nda' ||
          input.kind === 'company_handbook_ack'
        ? null
        : 6;
  const expiryDate = defaultExpiryMonths ? addMonthsToIsoDate(todayIso, defaultExpiryMonths) : null;

  return {
    templateKind: input.kind,
    contractNumber: null,
    partyA: {
      name: orgNameClean || 'Doanh nghiệp của bạn (Bên A)',
      taxCode: orgTaxCodeClean || null,
      address: orgAddressClean || null,
      representative: orgRepClean || null,
    },
    partyB: {
      name: partyBName,
      taxCode: partyBTaxCode || null,
      address: partyBAddress || null,
      representative: partyBRep || null,
    },
    scopeSummary: DEFAULT_STARTER_SCOPE_VI[input.kind],
    contractValue: null,
    currency: 'VND',
    effectiveDate: todayIso,
    expiryDate,
    customClauses: [],
  };
}

const FORMAT_CONTROL_RE = /\p{Cf}+/gu;
const DECIMAL_VALUE_RE = /^(0|[1-9]\d{0,17})(?:\.(\d{1,4}))?$/;

export function neutralizeContractInputText(raw: string): string {
  let out = raw
    .replace(FORMAT_CONTROL_RE, '')
    .replace(/(?![\t\n\r])\p{Cc}/gu, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/([{}])\p{M}+/gu, '$1')
    .trim();
  while (out.includes('{{') || out.includes('}}')) {
    out = out.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }');
  }
  return out;
}

export function formatContractDecimalAmount(rawDecimal: string, currency: SignContractCurrency): string {
  const cleaned = neutralizeContractInputText(rawDecimal);
  const match = DECIMAL_VALUE_RE.exec(cleaned);
  if (!match) {
    throw new Error('Invalid contract decimal value');
  }
  const whole = match[1]!;
  const fracRaw = (match[2] ?? '').replace(/0+$/, '');
  if (currency === 'USD') {
    const groupedUsd = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return fracRaw.length > 0 ? `${groupedUsd}.${fracRaw} USD` : `${groupedUsd} USD`;
  }
  const groupedVnd = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return fracRaw.length > 0 ? `${groupedVnd},${fracRaw} VND` : `${groupedVnd} VND`;
}

export function buildStarterContractClauses(input: SignContractDraftVariables): Array<{ heading: string; body: string }> {
  const scope = neutralizeContractInputText(input.scopeSummary);
  const effectiveDate = neutralizeContractInputText(input.effectiveDate);
  const expiryDate = input.expiryDate ? neutralizeContractInputText(input.expiryDate) : null;
  const formattedValue = input.contractValue
    ? formatContractDecimalAmount(input.contractValue, input.currency)
    : null;

  const baseClauses: Array<{ heading: string; body: string }> = [];

  switch (input.templateKind) {
    case 'nda_mutual':
      baseClauses.push(
        {
          heading: 'Điều 1. Mục đích và Thông tin mật (Purpose & Confidential Information)',
          body: `Hai bên trao đổi thông tin phục vụ nội dung hợp tác: ${scope}. Mọi tài liệu kỹ thuật, dữ liệu khách hàng, báo giá, mã nguồn và kế hoạch kinh doanh được chia sẻ giữa hai bên đều là Thông tin mật.`,
        },
        {
          heading: 'Điều 2. Nghĩa vụ bảo mật hai chiều (Mutual Confidentiality Obligations)',
          body: 'Mỗi bên cam kết bảo vệ Thông tin mật của bên kia tối thiểu như thông tin mật của chính mình, không tiết lộ cho bên thứ ba nếu không có sự chấp thuận bằng văn bản của bên sở hữu thông tin.',
        },
        {
          heading: 'Điều 3. Thời hạn hiệu lực (Term & Survival)',
          body: expiryDate
            ? `Thỏa thuận có hiệu lực từ ngày ${effectiveDate} đến ngày ${expiryDate}. Nghĩa vụ bảo mật tiếp tục duy trì sau khi kết thúc trao đổi.`
            : `Thỏa thuận có hiệu lực kể từ ngày ${effectiveDate} và nghĩa vụ bảo mật tiếp tục có hiệu lực trong suốt thời gian hợp tác và 24 tháng sau khi chấm dứt.`,
        },
      );
      break;

    case 'office_house_lease':
      baseClauses.push(
        {
          heading: 'Điều 1. Đối tượng cho thuê và Mục đích sử dụng (Leased Premises & Purpose)',
          body: `Bên A đồng ý cho thuê và Bên B đồng ý thuê mặt bằng / nhà ở theo thông tin và mục đích sử dụng sau: ${scope}. Bên B sử dụng đúng mục đích hợp pháp, tuân thủ quy định phòng cháy chữa cháy, an ninh trật tự và nội quy tòa nhà hoặc khu dân cư theo Bộ luật Dân sự 2015.`,
        },
        {
          heading: 'Điều 2. Thời hạn thuê (Lease Term)',
          body: expiryDate
            ? `Thời hạn thuê bắt đầu từ ngày ${effectiveDate} đến hết ngày ${expiryDate}. Khi có nhu cầu gia hạn, Bên B thông báo bằng văn bản cho Bên A trước ít nhất 30 ngày trước ngày hết hạn.`
            : `Thời hạn thuê bắt đầu từ ngày ${effectiveDate} và kéo dài theo chu kỳ thỏa thuận giữa hai bên. Khi có nhu cầu gia hạn hoặc điều chỉnh thời hạn, hai bên thông báo bằng văn bản trước ít nhất 30 ngày.`,
        },
        {
          heading: 'Điều 3. Giá thuê hàng tháng, Tiền đặt cọc và Thanh toán (Monthly Rent, Security Deposit & Payment)',
          body: formattedValue
            ? `Giá thuê hàng tháng là ${formattedValue} (chưa bao gồm chi phí điện, nước và phí dịch vụ tòa nhà nếu không có thỏa thuận khác). Bên B thanh toán tiền thuê định kỳ trong vòng 05 ngày đầu của mỗi kỳ thanh toán. Tiền đặt cọc bảo đảm thực hiện hợp đồng được hoàn trả không tính lãi cho Bên B trong vòng 15 ngày kể từ khi kết thúc hợp đồng, hoàn tất bàn giao mặt bằng nguyên trạng và thanh toán đầy đủ các khoản phí phát sinh.`
            : 'Giá thuê hàng tháng, lịch thanh toán định kỳ và mức tiền đặt cọc thực hiện theo phụ lục xác nhận giữa hai bên. Tiền đặt cọc được hoàn trả cho Bên B trong vòng 15 ngày sau khi bàn giao mặt bằng nguyên trạng và tất toán đầy đủ chi phí phát sinh.',
        },
        {
          heading: 'Điều 4. Chi phí điện, nước, quản lý và Bảo trì (Utilities & Maintenance)',
          body: 'Trong thời gian thuê, Bên B chịu trách nhiệm thanh toán đúng hạn chi phí điện, nước, internet, vệ sinh và phí quản lý vận hành theo chỉ số sử dụng thực tế. Bên A chịu trách nhiệm sửa chữa hư hỏng thuộc kết cấu chính của bất động sản; Bên B chịu trách nhiệm bảo quản trang thiết bị bàn giao và khắc phục hư hỏng do lỗi sử dụng.',
        },
        {
          heading: 'Điều 5. Chấm dứt trước hạn, Bất khả kháng và Giải quyết tranh chấp (Early Termination, Force Majeure & Disputes)',
          body: 'Mỗi bên muốn chấm dứt hợp đồng trước hạn phải thông báo bằng văn bản cho bên kia trước ít nhất 30 ngày. Trường hợp xảy ra sự kiện bất khả kháng theo Bộ luật Dân sự 2015 (thiên tai, dịch bệnh, quyết định của cơ quan nhà nước có thẩm quyền), hai bên được miễn trách nhiệm bồi thường trong phạm vi ảnh hưởng trực tiếp. Mọi tranh chấp được ưu tiên thương lượng hòa giải; nếu không đạt thỏa thuận, tranh chấp được giải quyết tại Tòa án nhân dân có thẩm quyền tại Việt Nam.',
        },
      );
      break;

    case 'service_agreement':
      baseClauses.push(
        {
          heading: 'Điều 1. Phạm vi dịch vụ (Scope of Services)',
          body: `Bên B thực hiện cung cấp dịch vụ cho Bên A theo phạm vi sau: ${scope}.`,
        },
        {
          heading: 'Điều 2. Phí dịch vụ và Thanh toán (Service Fee & Payment)',
          body: formattedValue
            ? `Tổng giá trị hợp đồng (chưa bao gồm thuế GTGT nếu có theo quy định pháp luật): ${formattedValue}. Bên A thanh toán chuyển khoản theo tiến độ nghiệm thu thực tế.`
            : 'Phí dịch vụ và lộ trình thanh toán thực hiện theo phụ lục báo giá được hai bên xác nhận bằng văn bản.',
        },
        {
          heading: 'Điều 3. Thời hạn thực hiện và Nghiệm thu (Term & Acceptance)',
          body: expiryDate
            ? `Hợp đồng có hiệu lực từ ngày ${effectiveDate} đến ngày ${expiryDate}. Hai bên lập biên bản nghiệm thu khi hoàn thành từng hạng mục.`
            : `Hợp đồng có hiệu lực kể từ ngày ${effectiveDate} cho đến khi hai bên hoàn tất nghĩa vụ bàn giao và thanh toán.`,
        },
      );
      break;

    case 'acceptance_minutes':
      baseClauses.push(
        {
          heading: 'Điều 1. Nội dung công việc nghiệm thu (Accepted Deliverables)',
          body: `Hai bên tiến hành kiểm tra, đối chiếu và nghiệm thu kết quả thực hiện công việc: ${scope}.`,
        },
        {
          heading: 'Điều 2. Kết luận nghiệm thu và Giá trị xác nhận (Acceptance Conclusion & Value)',
          body: formattedValue
            ? `Hai bên thống nhất xác nhận công việc đạt yêu cầu chất lượng. Giá trị khối lượng hoàn thành được nghiệm thu là: ${formattedValue}.`
            : 'Hai bên thống nhất xác nhận toàn bộ hạng mục bàn giao đạt yêu cầu theo thỏa thuận.',
        },
        {
          heading: 'Điều 3. Hiệu lực biên bản (Effect of Minutes)',
          body: `Biên bản được lập ngày ${effectiveDate}${expiryDate ? ` (thời hạn bảo hành/hỗ trợ đến ${expiryDate})` : ''} làm căn cứ xuất hóa đơn và thanh toán giữa hai bên.`,
        },
      );
      break;

    case 'liquidation_minutes':
      baseClauses.push(
        {
          heading: 'Điều 1. Xác nhận hoàn thành nghĩa vụ (Confirmation of Performance)',
          body: `Hai bên xác nhận đã thực hiện đầy đủ quyền và nghĩa vụ đối với nội dung hợp tác: ${scope}.`,
        },
        {
          heading: 'Điều 2. Quyết toán tài chính (Financial Settlement)',
          body: formattedValue
            ? `Tổng giá trị quyết toán thanh lý được hai bên đối chiếu thống nhất là: ${formattedValue}. Sau khi hoàn tất thanh toán khoản này, không bên nào còn công nợ tồn đọng.`
            : 'Hai bên xác nhận đã hoàn tất toàn bộ nghĩa vụ đối chiếu và thanh toán, không còn công nợ phát sinh.',
        },
        {
          heading: 'Điều 3. Chấm dứt và Thanh lý hợp đồng (Termination & Release)',
          body: `Hợp đồng chính thức được thanh lý kể từ ngày ${effectiveDate}${expiryDate ? ` (ngày tất toán cuối: ${expiryDate})` : ''}. Các cam kết bảo mật thông tin vẫn giữ nguyên hiệu lực theo thỏa thuận gốc.`,
        },
      );
      break;

    case 'freelancer_contract':
      baseClauses.push(
        {
          heading: 'Điều 1. Nội dung công việc giao khoán (Contracted Deliverables)',
          body: `Bên A giao khoán và Bên B nhận thực hiện độc lập các đầu việc chuyên môn: ${scope}. Hợp đồng này là hợp đồng dịch vụ dân sự độc lập theo Bộ luật Dân sự 2015.`,
        },
        {
          heading: 'Điều 2. Thù lao dịch vụ và Khấu trừ thuế TNCN (Service Fee & PIT Withholding)',
          body: formattedValue
            ? `Tổng thù lao dịch vụ hoàn thành công việc là: ${formattedValue}. Bên A thực hiện khấu trừ thuế thu nhập cá nhân tại nguồn (nếu thuộc diện khấu trừ theo quy định thuế hiện hành) trước khi chuyển khoản cho Bên B.`
            : 'Thù lao được tính theo khối lượng bàn giao được Bên A nghiệm thu và khấu trừ thuế TNCN theo quy định pháp luật hiện hành.',
        },
        {
          heading: 'Điều 3. Thời gian thực hiện và Bảo mật (Timeline & Confidentiality)',
          body: expiryDate
            ? `Thời gian thực hiện từ ngày ${effectiveDate} đến ngày ${expiryDate}. Bên B cam kết bảo mật tài liệu nội bộ và bàn giao quyền sở hữu sản phẩm hoàn thành cho Bên A.`
            : `Hợp đồng bắt đầu từ ngày ${effectiveDate}. Bên B cam kết bảo mật tài liệu nội bộ và bàn giao sản phẩm đúng tiến độ cam kết.`,
        },
      );
      break;

    case 'goods_purchase':
      baseClauses.push(
        {
          heading: 'Điều 1. Hàng hóa, Chất lượng và Giao nhận (Goods, Quality & Delivery)',
          body: `Bên B bán và Bên A mua hàng hóa theo danh mục, số lượng và quy cách sau: ${scope}. Việc giao nhận thực hiện theo Luật Thương mại 2005; Bên A kiểm tra số lượng, chất lượng và ký biên bản bàn giao, nghiệm thu trong vòng 05 ngày làm việc kể từ ngày nhận hàng.`,
        },
        {
          heading: 'Điều 2. Giá trị hợp đồng, Thuế GTGT, Hóa đơn điện tử và Thanh toán (Price, VAT, e-Invoice & Payment)',
          body: formattedValue
            ? `Tổng giá trị hợp đồng là ${formattedValue} (đã bao gồm thuế GTGT theo thuế suất hiện hành; Bên B xuất hóa đơn điện tử GTGT hợp lệ cho Bên A). Bên A thanh toán chuyển khoản trong vòng 15 ngày kể từ ngày nghiệm thu giao nhận và nhận đủ hóa đơn điện tử hợp lệ.`
            : 'Đơn giá, tổng giá trị hợp đồng và mức thuế suất GTGT (8% hoặc 10% theo quy định hiện hành) được xác định theo phụ lục đơn đặt hàng. Bên B xuất hóa đơn điện tử GTGT hợp lệ và Bên A thanh toán trong vòng 15 ngày kể từ ngày nghiệm thu và nhận đủ hóa đơn.',
        },
        {
          heading: 'Điều 3. Bảo hành, Phạt vi phạm và Thời hạn (Warranty, Penalty Cap & Term)',
          body: expiryDate
            ? `Hợp đồng có hiệu lực từ ngày ${effectiveDate} đến ngày ${expiryDate}. Bên B bảo hành hàng hóa theo tiêu chuẩn nhà sản xuất và đổi mới nếu có lỗi kỹ thuật. Mức phạt vi phạm tối đa không vượt quá 8% giá trị phần nghĩa vụ bị vi phạm theo Điều 301 Luật Thương mại 2005.`
            : `Hợp đồng có hiệu lực kể từ ngày ${effectiveDate}. Bên B bảo hành hàng hóa theo tiêu chuẩn nhà sản xuất và đổi mới nếu có lỗi kỹ thuật. Mức phạt vi phạm tối đa không vượt quá 8% giá trị phần nghĩa vụ bị vi phạm theo Điều 301 Luật Thương mại 2005.`,
        },
      );
      break;

    case 'business_cooperation':
      baseClauses.push(
        {
          heading: 'Điều 1. Phạm vi hợp tác kinh doanh / đại lý (Cooperation & Agency Scope)',
          body: `Hai bên thỏa thuận hợp tác kinh doanh / đại lý thương mại theo Bộ luật Dân sự 2015 và Luật Thương mại 2005 với nội dung: ${scope}. Mỗi bên tự chịu trách nhiệm pháp lý đối với hoạt động kinh doanh độc lập của mình.`,
        },
        {
          heading: 'Điều 2. Phân chia doanh thu / hoa hồng và Kỳ đối soát (Revenue/Commission Split & Settlement)',
          body: formattedValue
            ? `Giá trị dự kiến / hạn mức hợp tác là ${formattedValue} (đã nêu rõ cơ sở tính thuế GTGT và nghĩa vụ xuất hóa đơn điện tử theo quy định). Hai bên đối soát doanh thu, hoa hồng định kỳ hằng tháng và hoàn tất thanh toán trong vòng 10 ngày làm việc sau khi ký biên bản đối soát và nhận hóa đơn điện tử hợp lệ.`
            : 'Tỷ lệ phân chia doanh thu hoặc hoa hồng đại lý thực hiện theo phụ lục chính sách thương mại đính kèm. Hai bên đối soát định kỳ hằng tháng, xuất hóa đơn điện tử GTGT hợp lệ và thanh toán trong vòng 10 ngày làm việc sau khi xác nhận đối soát.',
        },
        {
          heading: 'Điều 3. Thời hạn và Chấm dứt hợp đồng (Term & Termination)',
          body: expiryDate
            ? `Hợp đồng có hiệu lực từ ngày ${effectiveDate} đến ngày ${expiryDate}. Mỗi bên có quyền đơn phương chấm dứt hợp đồng trước hạn bằng thông báo văn bản trước ít nhất 30 ngày và hoàn tất đối soát công nợ phát sinh.`
            : `Hợp đồng có hiệu lực kể từ ngày ${effectiveDate}. Mỗi bên có quyền đơn phương chấm dứt hợp đồng bằng thông báo văn bản trước ít nhất 30 ngày và hoàn tất đối soát công nợ phát sinh.`,
        },
      );
      break;

    case 'combined_acceptance_liquidation': {
      const refNote = input.contractNumber?.trim()
        ? `Số hợp đồng gốc: ${neutralizeContractInputText(input.contractNumber)}. `
        : '';
      baseClauses.push(
        {
          heading: 'Điều 1. Nghiệm thu bàn giao (Handover & Acceptance)',
          body: `${refNote}Ngày nghiệm thu: ${effectiveDate}. Hai bên xác nhận hoàn tất bàn giao và nghiệm thu đạt yêu cầu: ${scope}.`,
        },
        {
          heading: 'Điều 2. Quyết toán giá trị & Hóa đơn GTGT (Final Settlement & VAT Invoice)',
          body: formattedValue
            ? `Số tiền quyết toán cuối cùng là ${formattedValue} (đã bao gồm thuế GTGT; Bên B xuất hóa đơn điện tử GTGT hợp lệ). Bên A thanh toán trong vòng 07 ngày làm việc kể từ ngày ký biên bản này.`
            : 'Hai bên xác nhận số tiền quyết toán cuối cùng và hóa đơn điện tử GTGT hợp lệ theo phụ lục đính kèm; Bên A thanh toán trong vòng 07 ngày làm việc kể từ ngày ký biên bản này.',
        },
        {
          heading: 'Điều 3. Thanh lý hợp đồng (Final Liquidation)',
          body: `Kể từ ngày ${effectiveDate}${expiryDate ? ` (hạn tất toán cuối: ${expiryDate})` : ''}, sau khi hoàn tất thanh toán khoản quyết toán tại Điều 2, hợp đồng gốc mặc nhiên được thanh lý và không bên nào còn công nợ tồn đọng.`,
        },
      );
      break;
    }

    case 'internal_advance_request':
      baseClauses.push(
        {
          heading: 'Điều 1. Nội dung và Số tiền đề nghị tạm ứng / thanh toán (Purpose & Amount)',
          body: formattedValue
            ? `Ngày lập đề nghị: ${effectiveDate}. Người đề nghị trình duyệt khoản tạm ứng / thanh toán nội bộ cho nội dung: ${scope} với tổng số tiền là ${formattedValue}.`
            : `Ngày lập đề nghị: ${effectiveDate}. Người đề nghị trình duyệt khoản tạm ứng / thanh toán nội bộ cho nội dung: ${scope} theo bảng kê chi tiết đính kèm.`,
        },
        {
          heading: 'Điều 2. Chứng từ kế toán và Thời hạn hoàn ứng (Receipts & Settlement Deadline)',
          body: expiryDate
            ? `Người đề nghị cam kết sử dụng khoản chi đúng mục đích đã duyệt và nộp đủ hóa đơn, chứng từ hợp lệ cho bộ phận kế toán chậm nhất đến ngày ${expiryDate}, đồng thời hoàn trả số tiền chưa sử dụng hết (nếu có).`
            : 'Người đề nghị cam kết sử dụng khoản chi đúng mục đích đã duyệt và nộp đủ hóa đơn, chứng từ hợp lệ cho bộ phận kế toán trong vòng 07 ngày làm việc sau khi hoàn tất công việc.',
        },
        {
          heading: 'Điều 3. Hiệu lực phê duyệt nội bộ (Internal Approval Effect)',
          body: 'Phiếu đề nghị có hiệu lực chi trả khi có chữ ký điện tử của người đề nghị và người phê duyệt theo quy chế tài chính nội bộ và Luật Kế toán 2015.',
        },
      );
      break;

    case 'employee_asset_handover':
      baseClauses.push(
        {
          heading: 'Điều 1. Danh mục tài sản, thiết bị bàn giao (Handed-Over Assets)',
          body: formattedValue
            ? `Ngày bàn giao: ${effectiveDate}. Công ty bàn giao cho nhân viên sử dụng tài sản, thiết bị: ${scope} (giá trị tham chiếu: ${formattedValue}). Hai bên đã kiểm tra thực tế và xác nhận tài sản hoạt động bình thường tại thời điểm bàn giao.`
            : `Ngày bàn giao: ${effectiveDate}. Công ty bàn giao cho nhân viên sử dụng tài sản, thiết bị: ${scope}. Hai bên đã kiểm tra thực tế và xác nhận tài sản hoạt động bình thường tại thời điểm bàn giao.`,
        },
        {
          heading: 'Điều 2. Nghĩa vụ bảo quản và sử dụng đúng mục đích (Custody & Proper Use)',
          body: 'Nhân viên sử dụng tài sản đúng mục đích công việc, giữ gìn cẩn thận, không tự ý cho mượn hoặc chuyển giao cho bên thứ ba, và thông báo ngay cho quản lý trong vòng 24 giờ nếu phát sinh hư hỏng hoặc mất mát.',
        },
        {
          heading: 'Điều 3. Hoàn trả tài sản (Asset Return)',
          body: expiryDate
            ? `Nhân viên hoàn trả đầy đủ tài sản kèm phụ kiện khi đến hạn thu hồi (${expiryDate}), khi điều chuyển vị trí hoặc khi chấm dứt hợp đồng lao động theo Bộ luật Lao động 2019.`
            : 'Nhân viên hoàn trả đầy đủ tài sản kèm phụ kiện theo yêu cầu của công ty khi điều chuyển vị trí hoặc khi chấm dứt hợp đồng lao động theo Bộ luật Lao động 2019.',
        },
      );
      break;

    case 'internal_employee_nda':
      baseClauses.push(
        {
          heading: 'Điều 1. Phạm vi thông tin bảo mật nhân sự (Confidential Information Scope)',
          body: `Kể từ ngày ${effectiveDate}, nhân sự cam kết bảo mật toàn bộ thông tin nội bộ được tiếp cận trong quá trình làm việc, bao gồm: ${scope}.`,
        },
        {
          heading: 'Điều 2. Nghĩa vụ bảo vệ dữ liệu và giới hạn chia sẻ (Data Protection & Non-Disclosure)',
          body: 'Nhân sự chỉ sử dụng thông tin mật cho nhiệm vụ được phân công, không sao chép ra thiết bị cá nhân hoặc tiết lộ cho bên thứ ba khi chưa được Ban Giám đốc chấp thuận bằng văn bản.',
        },
        {
          heading: 'Điều 3. Thời hạn bảo mật và Hoàn trả tài liệu (Survival & Return of Materials)',
          body: expiryDate
            ? `Cam kết bảo mật có hiệu lực từ ngày ${effectiveDate} đến ngày ${expiryDate} và tiếp tục duy trì sau khi chấm dứt làm việc. Nhân sự có nghĩa vụ bàn giao, xóa bỏ toàn bộ bản sao tài liệu mật khi nghỉ việc theo Bộ luật Lao động 2019.`
            : `Cam kết bảo mật có hiệu lực từ ngày ${effectiveDate} trong suốt thời gian làm việc và tối thiểu 24 tháng sau khi chấm dứt làm việc. Nhân sự có nghĩa vụ bàn giao, xóa bỏ toàn bộ bản sao tài liệu mật khi nghỉ việc.`,
        },
      );
      break;

    case 'company_handbook_ack':
      baseClauses.push(
        {
          heading: 'Điều 1. Xác nhận tiếp nhận và đọc hiểu Nội quy công ty (Handbook Receipt)',
          body: `Vào ngày ${effectiveDate}, nhân viên xác nhận đã nhận và đọc hiểu đầy đủ nội dung Nội quy lao động, sổ tay nhân viên và chính sách nội bộ: ${scope}.`,
        },
        {
          heading: 'Điều 2. Cam kết tuân thủ quy định làm việc (Compliance Commitment)',
          body: 'Nhân viên cam kết tuân thủ quy định về thời giờ làm việc, kỷ luật lao động, bảo mật thông tin, sử dụng tài sản công ty và quy trình phê duyệt nội bộ theo Bộ luật Lao động 2019.',
        },
        {
          heading: 'Điều 3. Hiệu lực và cập nhật chính sách (Policy Updates)',
          body: expiryDate
            ? `Bản xác nhận áp dụng từ ngày ${effectiveDate} (kỳ rà soát tiếp theo: ${expiryDate}) và được lưu trữ điện tử trong hồ sơ nhân sự.`
            : `Bản xác nhận áp dụng từ ngày ${effectiveDate} và được lưu trữ điện tử trong hồ sơ nhân sự. Công ty sẽ thông báo trước khi cập nhật chính sách mới.`,
        },
      );
      break;

    case 'internal_signing_auth':
      baseClauses.push(
        {
          heading: 'Điều 1. Phạm vi và Hạn mức ủy quyền ký duyệt nội bộ (Delegation Scope & Limit)',
          body: formattedValue
            ? `Người ủy quyền giao cho nhân sự được ủy quyền thay mặt ký duyệt trong phạm vi: ${scope}, với hạn mức phê duyệt tối đa là ${formattedValue}.`
            : `Người ủy quyền giao cho nhân sự được ủy quyền thay mặt ký duyệt trong phạm vi: ${scope} theo quy chế phân quyền nội bộ của công ty.`,
        },
        {
          heading: 'Điều 2. Thời hạn hiệu lực và Không ủy quyền lại (Validity Period & Non-Subdelegation)',
          body: expiryDate
            ? `Giấy ủy quyền có hiệu lực từ ngày ${effectiveDate} đến hết ngày ${expiryDate} hoặc cho đến khi có thông báo thu hồi bằng văn bản. Người được ủy quyền không được ủy quyền lại cho bên thứ ba.`
            : `Giấy ủy quyền có hiệu lực từ ngày ${effectiveDate} trong thời hạn tối đa 06 tháng hoặc cho đến khi có thông báo thu hồi bằng văn bản. Người được ủy quyền không được ủy quyền lại cho bên thứ ba.`,
        },
        {
          heading: 'Điều 3. Nghĩa vụ báo cáo và Trách nhiệm (Reporting & Accountability)',
          body: 'Người được ủy quyền có trách nhiệm kiểm tra tính hợp lệ của hồ sơ trước khi ký, báo cáo định kỳ các chứng từ đã duyệt và chịu trách nhiệm đối với mọi hành vi vượt quá phạm vi hoặc hạn mức ủy quyền theo Bộ luật Dân sự 2015 và Luật Doanh nghiệp 2020.',
        },
      );
      break;
  }

  const custom: Array<{ heading: string; body: string }> = (input.customClauses ?? []).map(
    (clause: SignContractClauseItem, idx: number) => ({
      heading: neutralizeContractInputText(clause.heading) || `Điều bổ sung ${idx + 1}`,
      body: neutralizeContractInputText(clause.body),
    }),
  );

  baseClauses.push(...custom.filter((c) => c.body.length > 0));

  baseClauses.push({
    heading: `Điều ${baseClauses.length + 1}. Điều khoản chung và Chữ ký điện tử (General Provisions & e-Signature)`,
    body: 'Văn bản này được giao kết theo pháp luật Việt Nam (Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023). Hai bên đã đọc kỹ toàn văn, thống nhất nội dung và ký xác nhận điện tử dưới đây.',
  });

  return baseClauses;
}

const MARGIN = 44;
const CONTENT_WIDTH = SIGN_PDF_A4_WIDTH - MARGIN * 2;
const PAGE_TOP = SIGN_PDF_A4_HEIGHT - MARGIN;
const PAGE_BOTTOM = MARGIN + 30;
const BODY_SIZE = 9.5;
const BODY_LEADING = 13.5;

const INK: SignPdfRgb = [0.09, 0.1, 0.14];
const MUTED: SignPdfRgb = [0.38, 0.41, 0.47];
const RULE: SignPdfRgb = [0.76, 0.78, 0.83];
const BOX_BG: SignPdfRgb = [0.98, 0.98, 0.99];
const SIGN_TAG_INK: SignPdfRgb = [0.55, 0.58, 0.65];

function wrapText(fonts: SignPdfFontSet, text: string, weight: SignPdfFontWeight, size: number, maxWidth: number): string[] {
  const cleaned = neutralizeContractInputText(text);
  if (!cleaned) return [''];
  const paragraphs = cleaned.split(/\n+/);
  const lines: string[] = [];
  for (const para of paragraphs) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push('');
      continue;
    }
    let current = '';
    for (const word of words) {
      if (!current) {
        if (fonts.measure(word, weight, size) <= maxWidth) {
          current = word;
        } else {
          let chunk = '';
          for (const ch of Array.from(word)) {
            if (chunk && fonts.measure(chunk + ch, weight, size) > maxWidth) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk += ch;
            }
          }
          current = chunk;
        }
        continue;
      }
      const candidate = `${current} ${word}`;
      if (fonts.measure(candidate, weight, size) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }
  return lines.length > 0 ? lines : [''];
}

class StarterPdfCursor {
  readonly doc: SignPdfDocument;
  readonly fonts: SignPdfFontSet;
  page: SignPdfPage;
  y: number;

  constructor(fonts: SignPdfFontSet, title: string, author: string) {
    this.fonts = fonts;
    this.doc = new SignPdfDocument(fonts, { title, author, subject: title });
    this.page = this.doc.addPage();
    this.y = PAGE_TOP;
  }

  ensureSpace(requiredPt: number): void {
    if (this.y - requiredPt < PAGE_BOTTOM) {
      this.page = this.doc.addPage();
      this.y = PAGE_TOP;
    }
  }

  writeParagraph(
    text: string,
    opts: { weight?: SignPdfFontWeight; size?: number; color?: SignPdfRgb; align?: 'left' | 'center'; gapAfter?: number } = {},
  ): void {
    const weight = opts.weight ?? 'regular';
    const size = opts.size ?? BODY_SIZE;
    const color = opts.color ?? INK;
    const leading = Math.max(BODY_LEADING, size * 1.42);
    const wrapped = wrapText(this.fonts, text, weight, size, CONTENT_WIDTH);
    for (const line of wrapped) {
      this.ensureSpace(leading);
      this.y -= size;
      const x =
        opts.align === 'center'
          ? MARGIN + Math.max(0, (CONTENT_WIDTH - this.fonts.measure(line, weight, size)) / 2)
          : MARGIN;
      this.page.text(x, this.y, line, { weight, size, color });
      this.y -= leading - size;
    }
    if (opts.gapAfter) {
      this.y -= opts.gapAfter;
    }
  }
}

export function buildStarterContractTitle(input: SignContractDraftVariables): string {
  const meta = STARTER_CONTRACT_TEMPLATES[input.templateKind];
  const partyBName = neutralizeContractInputText(input.partyB.name);
  return `${meta.labelVi} - ${partyBName}`.slice(0, 280);
}

export function buildStarterContractFilename(input: SignContractDraftVariables): string {
  const slugKind = input.templateKind.replace(/_/g, '-');
  const datePart = neutralizeContractInputText(input.effectiveDate).replace(/[^0-9-]/g, '') || 'draft';
  return `${slugKind}-${datePart}.pdf`;
}

export interface StarterPreplacedField {
  readonly roleKey: 'r1' | 'r2';
  readonly fieldType: 'signature' | 'date' | 'text';
  readonly pageNumber: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly wNorm: number;
  readonly hNorm: number;
  readonly label: string;
  readonly required: boolean;
  readonly fontSizePt?: number;
}

export interface RenderedStarterContractPdf {
  readonly title: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly pageCount: number;
  readonly preplacedFields: readonly StarterPreplacedField[];
}

function roundNorm(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function pdfRectToNorm(pdfLeft: number, pdfBottom: number, pdfWidth: number, pdfTop: number): {
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
} {
  const clampedLeft = Math.max(0, Math.min(SIGN_PDF_A4_WIDTH - 1, pdfLeft));
  const clampedWidth = Math.max(1, Math.min(SIGN_PDF_A4_WIDTH - clampedLeft, pdfWidth));
  const clampedTop = Math.max(1, Math.min(SIGN_PDF_A4_HEIGHT, pdfTop));
  const clampedBottom = Math.max(0, Math.min(clampedTop - 1, pdfBottom));

  const xNorm = roundNorm(clampedLeft / SIGN_PDF_A4_WIDTH);
  const wNorm = roundNorm(Math.min(1 - xNorm, clampedWidth / SIGN_PDF_A4_WIDTH));
  const yNorm = roundNorm((SIGN_PDF_A4_HEIGHT - clampedTop) / SIGN_PDF_A4_HEIGHT);
  const hNorm = roundNorm(Math.min(1 - yNorm, (clampedTop - clampedBottom) / SIGN_PDF_A4_HEIGHT));
  return { xNorm, yNorm, wNorm, hNorm };
}

function buildTwoColumnPreplacedFields(params: {
  pageNumber: number;
  leftX: number;
  rightX: number;
  colWidth: number;
  boxTop: number;
  boxBottom: number;
}): readonly StarterPreplacedField[] {
  const { pageNumber, leftX, rightX, colWidth, boxTop, boxBottom } = params;
  const fieldXLeft = leftX + 10;
  const fieldXRight = rightX + 10;
  const fieldW = colWidth - 20;

  const sigBottom = boxBottom + 28;
  const sigTop = boxTop - 4;
  const dateBottom = boxBottom + 6;
  const dateTop = boxBottom + 24;
  const nameBottom = Math.max(MARGIN + 18, boxBottom - 22);
  const nameTop = Math.max(nameBottom + 16, boxBottom - 2);

  return [
    {
      roleKey: 'r1',
      fieldType: 'signature',
      pageNumber,
      ...pdfRectToNorm(fieldXLeft, sigBottom, fieldW, sigTop),
      label: 'Chữ ký Bên A',
      required: true,
    },
    {
      roleKey: 'r1',
      fieldType: 'date',
      pageNumber,
      ...pdfRectToNorm(fieldXLeft, dateBottom, fieldW, dateTop),
      label: 'Ngày ký Bên A',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r1',
      fieldType: 'text',
      pageNumber,
      ...pdfRectToNorm(fieldXLeft, nameBottom, fieldW, nameTop),
      label: 'Họ tên & chức vụ Bên A',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r2',
      fieldType: 'signature',
      pageNumber,
      ...pdfRectToNorm(fieldXRight, sigBottom, fieldW, sigTop),
      label: 'Chữ ký Bên B',
      required: true,
    },
    {
      roleKey: 'r2',
      fieldType: 'date',
      pageNumber,
      ...pdfRectToNorm(fieldXRight, dateBottom, fieldW, dateTop),
      label: 'Ngày ký Bên B',
      required: true,
      fontSizePt: 10,
    },
    {
      roleKey: 'r2',
      fieldType: 'text',
      pageNumber,
      ...pdfRectToNorm(fieldXRight, nameBottom, fieldW, nameTop),
      label: 'Họ tên & chức vụ Bên B',
      required: true,
      fontSizePt: 10,
    },
  ];
}

export function isDynamicReflowStarterKind(kind: string): kind is SignDynamicReflowStarterKind {
  return (SIGN_DYNAMIC_REFLOW_STARTER_KINDS as readonly string[]).includes(kind);
}

export function buildA4PageDimensions(pageCount: number): Array<{ page: number; widthPt: number; heightPt: number }> {
  const safeCount = Math.max(1, Math.min(200, Math.floor(pageCount)));
  return Array.from({ length: safeCount }, (_, idx) => ({
    page: idx + 1,
    widthPt: Number(SIGN_PDF_A4_WIDTH.toFixed(2)),
    heightPt: Number(SIGN_PDF_A4_HEIGHT.toFixed(2)),
  }));
}

export function buildDefaultStarterIntakeSchema(kind: SignDynamicReflowStarterKind): SignDirectIntakeField[] {
  const meta = STARTER_CONTRACT_TEMPLATES[kind];
  const fields: SignDirectIntakeField[] = [
    {
      key: 'party_b_name',
      label: 'Tên doanh nghiệp / Cá nhân (Bên B)',
      type: 'text',
      required: true,
      maxLength: 200,
      placeholder: 'VD: Công ty TNHH Thương mại ABC hoặc Nguyễn Văn A',
    },
    {
      key: 'party_b_tax_code',
      label: 'Mã số thuế / Số CCCD (Bên B)',
      type: 'text',
      required: false,
      maxLength: 32,
      placeholder: 'VD: 0312345678 hoặc 079090001234',
    },
    {
      key: 'party_b_address',
      label: 'Địa chỉ trụ sở / Liên hệ (Bên B)',
      type: 'text',
      required: true,
      maxLength: 500,
      placeholder: 'Số nhà, đường, phường/xã, quận/huyện, tỉnh/thành phố',
    },
    {
      key: 'party_b_representative',
      label: 'Người đại diện ký (Bên B)',
      type: 'text',
      required: false,
      maxLength: 160,
      placeholder: 'Họ và tên người đại diện',
    },
    {
      key: 'party_b_role_title',
      label: 'Chức vụ đại diện (Bên B)',
      type: 'text',
      required: false,
      maxLength: 120,
      placeholder: 'VD: Giám đốc',
    },
    {
      key: 'scope_summary',
      label: 'Phạm vi công việc / Nội dung thỏa thuận',
      type: 'text',
      required: false,
      maxLength: 500,
      placeholder: 'Để trống nếu giữ nguyên nội dung mặc định của mẫu',
    },
  ];
  if (meta.requiresValue) {
    fields.push({
      key: 'contract_value',
      label: 'Giá trị hợp đồng (VND)',
      type: 'number',
      required: false,
      maxLength: 30,
      placeholder: 'VD: 50000000',
    });
  }
  fields.push({
    key: 'effective_date',
    label: 'Ngày hiệu lực (YYYY-MM-DD)',
    type: 'date',
    required: false,
    maxLength: 10,
    placeholder: 'YYYY-MM-DD',
  });
  return fields;
}

export function parseStrictStarterDecimal(raw: string): string {
  const cleaned = neutralizeContractInputText(raw);
  if (!DECIMAL_VALUE_RE.test(cleaned)) {
    throw new Error('Contract value must be a non-negative decimal number using dot notation (e.g. 50000000 or 50000000.5)');
  }
  const dec = money(cleaned);
  if (!dec.isFinite() || dec.isNegative()) {
    throw new Error('Contract value must be a non-negative decimal number');
  }
  const formatted = dec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();
  if (!DECIMAL_VALUE_RE.test(formatted)) {
    throw new Error('Contract value exceeds allowed decimal precision or range');
  }
  return formatted;
}

export function filterVisibleStarterIntakeValues(
  intakeSchema: readonly SignDirectIntakeField[] | null | undefined,
  values: Readonly<Record<string, string>> | null | undefined,
): Record<string, string> {
  if (!values) return {};
  const trimmed: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === 'string') {
      trimmed[k] = v.trim();
    }
  }
  if (!intakeSchema || intakeSchema.length === 0) {
    return trimmed;
  }
  const hiddenKeys = new Set<string>();
  for (const field of intakeSchema) {
    if (field.showWhen) {
      const driverVal = trimmed[field.showWhen.key] ?? '';
      if (driverVal !== field.showWhen.equals) {
        hiddenKeys.add(field.key);
      }
    }
  }
  if (hiddenKeys.size === 0) return trimmed;
  const visible: Record<string, string> = {};
  for (const [k, v] of Object.entries(trimmed)) {
    if (!hiddenKeys.has(k)) {
      visible[k] = v;
    }
  }
  return visible;
}

export function buildStarterDraftVariablesFromConfig(params: {
  readonly config: SignTemplateStarterConfig;
  readonly submittedName?: string | null | undefined;
  readonly values?: Readonly<Record<string, string>> | null | undefined;
  readonly todayIso?: string | null | undefined;
}): SignContractDraftVariables {
  const { config, submittedName } = params;
  const vals = params.values ?? {};
  const pick = (...keys: string[]): string | null => {
    for (const key of keys) {
      const raw = vals[key];
      if (typeof raw === 'string') {
        const clean = neutralizeContractInputText(raw);
        if (clean.length > 0) return clean;
      }
    }
    return null;
  };

  const todayIso =
    params.todayIso && /^\d{4}-\d{2}-\d{2}$/.test(params.todayIso.trim())
      ? params.todayIso.trim()
      : new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());

  const rawEffectiveDate = pick('effective_date', 'ngay_hieu_luc');
  const effectiveDate =
    rawEffectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(rawEffectiveDate) ? rawEffectiveDate : todayIso;

  const rawExpiryDate = pick('expiry_date', 'ngay_het_han');
  const expiryDate =
    rawExpiryDate && /^\d{4}-\d{2}-\d{2}$/.test(rawExpiryDate)
      ? rawExpiryDate
      : config.defaultExpiryMonths
        ? addMonthsToIsoDate(effectiveDate, config.defaultExpiryMonths)
        : null;

  const cleanSubmittedName = submittedName ? neutralizeContractInputText(submittedName).slice(0, 200) : '';
  const partyBName =
    pick('party_b_name', 'ten_ben_b', 'company_name', 'full_name') ??
    (cleanSubmittedName || null) ??
    (config.defaultPartyB?.name ? neutralizeContractInputText(config.defaultPartyB.name) : null) ??
    'Đối tác / Khách hàng (Bên B)';

  const partyBTaxCode =
    pick('party_b_tax_code', 'mst_ben_b', 'tax_code', 'cccd') ??
    (config.defaultPartyB?.taxCode ? neutralizeContractInputText(config.defaultPartyB.taxCode) : null);

  const partyBAddress =
    pick('party_b_address', 'dia_chi_ben_b', 'address') ??
    (config.defaultPartyB?.address ? neutralizeContractInputText(config.defaultPartyB.address) : null);

  const partyBRepresentative =
    pick('party_b_representative', 'dai_dien_ben_b', 'representative') ??
    (cleanSubmittedName && cleanSubmittedName !== partyBName ? cleanSubmittedName : null) ??
    (config.defaultPartyB?.representative ? neutralizeContractInputText(config.defaultPartyB.representative) : null);

  const partyBRoleTitle =
    pick('party_b_role_title', 'chuc_vu_ben_b', 'role_title') ??
    (config.defaultPartyB?.roleTitle ? neutralizeContractInputText(config.defaultPartyB.roleTitle) : null);

  const scopeSummary =
    pick('scope_summary', 'pham_vi_cong_viec', 'noi_dung') ??
    neutralizeContractInputText(config.defaultScopeSummary);

  const submittedValue = pick('contract_value', 'gia_tri_hop_dong', 'gia_thue');
  const contractValue =
    submittedValue !== null
      ? parseStrictStarterDecimal(submittedValue)
      : config.defaultContractValue
        ? parseStrictStarterDecimal(config.defaultContractValue)
        : null;

  const contractNumber = pick('contract_number', 'so_hop_dong');

  const customClauses = (config.customClauses ?? [])
    .map((c) => ({
      heading: neutralizeContractInputText(c.heading).slice(0, 200),
      body: neutralizeContractInputText(c.body).slice(0, 3000),
      proposedByAi: Boolean(c.proposedByAi),
    }))
    .filter((c) => c.heading.length > 0 && c.body.length > 0);

  return {
    templateKind: config.templateKind,
    contractNumber: contractNumber ? contractNumber.slice(0, 80) : null,
    partyA: {
      name: neutralizeContractInputText(config.partyA.name).slice(0, 200) || 'Doanh nghiệp của bạn (Bên A)',
      taxCode: config.partyA.taxCode ? neutralizeContractInputText(config.partyA.taxCode).slice(0, 32) : null,
      address: config.partyA.address ? neutralizeContractInputText(config.partyA.address).slice(0, 300) : null,
      representative: config.partyA.representative
        ? neutralizeContractInputText(config.partyA.representative).slice(0, 160)
        : null,
      roleTitle: config.partyA.roleTitle ? neutralizeContractInputText(config.partyA.roleTitle).slice(0, 120) : null,
    },
    partyB: {
      name: partyBName.slice(0, 200),
      taxCode: partyBTaxCode ? partyBTaxCode.slice(0, 32) : null,
      address: partyBAddress ? partyBAddress.slice(0, 500) : null,
      representative: partyBRepresentative ? partyBRepresentative.slice(0, 160) : null,
      roleTitle: partyBRoleTitle ? partyBRoleTitle.slice(0, 120) : null,
    },
    scopeSummary: scopeSummary.slice(0, 3000) || DEFAULT_STARTER_SCOPE_VI[config.templateKind],
    contractValue,
    currency: config.currency ?? 'VND',
    effectiveDate,
    expiryDate,
    customClauses,
  };
}

export function renderStarterContractPdf(
  input: SignContractDraftVariables,
  fonts: SignPdfFontSet = signContractFonts(),
): RenderedStarterContractPdf {
  const meta = STARTER_CONTRACT_TEMPLATES[input.templateKind];
  const partyAName = neutralizeContractInputText(input.partyA.name);
  const partyBName = neutralizeContractInputText(input.partyB.name);
  const title = buildStarterContractTitle(input);
  const filename = buildStarterContractFilename(input);
  const contractRef = input.contractNumber?.trim()
    ? neutralizeContractInputText(input.contractNumber)
    : `${input.effectiveDate.replace(/-/g, '')}/${input.templateKind.toUpperCase().slice(0, 4)}`;

  const cursor = new StarterPdfCursor(fonts, title, partyAName);

  cursor.writeParagraph('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 10.5, align: 'center' });
  cursor.writeParagraph('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 9.5, align: 'center', gapAfter: 4 });
  cursor.page.line(MARGIN + 170, cursor.y + 2, MARGIN + CONTENT_WIDTH - 170, cursor.y + 2, { color: RULE, width: 0.6 });
  cursor.y -= 10;

  cursor.writeParagraph(meta.headingVi, { weight: 'bold', size: 13.5, align: 'center' });
  cursor.writeParagraph(meta.headingEn, { weight: 'regular', size: 9, color: MUTED, align: 'center', gapAfter: 2 });
  cursor.writeParagraph(`Số / Ref: ${contractRef} | Ngày hiệu lực / Effective: ${neutralizeContractInputText(input.effectiveDate)}`, {
    weight: 'regular',
    size: 8.8,
    color: MUTED,
    align: 'center',
    gapAfter: 10,
  });

  const renderPartySection = (heading: string, party: SignContractDraftVariables['partyA']) => {
    cursor.writeParagraph(heading, { weight: 'bold', size: 10, gapAfter: 2 });
    cursor.writeParagraph(`Tên đơn vị / Cá nhân (Name): ${neutralizeContractInputText(party.name)}`, { weight: 'bold' });
    if (party.taxCode?.trim()) {
      cursor.writeParagraph(`Mã số thuế / CCCD (Tax/ID code): ${neutralizeContractInputText(party.taxCode)}`);
    }
    if (party.address?.trim()) {
      cursor.writeParagraph(`Địa chỉ (Address): ${neutralizeContractInputText(party.address)}`);
    }
    if (party.representative?.trim()) {
      const rep = neutralizeContractInputText(party.representative);
      const role = party.roleTitle?.trim() ? ` - Chức vụ: ${neutralizeContractInputText(party.roleTitle)}` : '';
      cursor.writeParagraph(`Đại diện (Representative): ${rep}${role}`);
    }
    cursor.y -= 6;
  };

  renderPartySection(`I. ${meta.partyARoleVi}`, input.partyA);
  renderPartySection(`II. ${meta.partyBRoleVi}`, input.partyB);

  const clauses = buildStarterContractClauses(input);
  for (const clause of clauses) {
    cursor.ensureSpace(34);
    cursor.writeParagraph(clause.heading, { weight: 'bold', size: 10, gapAfter: 2 });
    cursor.writeParagraph(clause.body, { weight: 'regular', size: BODY_SIZE, gapAfter: 7 });
  }

  // Two-column signature block with genuine {{signature, r1}}, {{date, r1}}, {{signature, r2}}, {{date, r2}} tags.
  const colGap = 24;
  const colWidth = (CONTENT_WIDTH - colGap) / 2;
  const leftX = MARGIN;
  const rightX = MARGIN + colWidth + colGap;

  const repALabel = input.partyA.representative?.trim()
    ? neutralizeContractInputText(input.partyA.representative)
    : partyAName;
  const repBLabel = input.partyB.representative?.trim()
    ? neutralizeContractInputText(input.partyB.representative)
    : partyBName;
  const leftNameLines = wrapText(fonts, repALabel, 'bold', 9, colWidth - 16);
  const rightNameLines = wrapText(fonts, repBLabel, 'bold', 9, colWidth - 16);
  const maxNameRows = Math.max(leftNameLines.length, rightNameLines.length);

  const boxHeight = 76;
  const totalSigBlockHeight = 14 + 13 + 12 + 8 + boxHeight + 16 + maxNameRows * 12 + 10;
  cursor.ensureSpace(totalSigBlockHeight);
  cursor.y -= 10;

  const drawCenteredColLine = (
    colX: number,
    baselineY: number,
    text: string,
    weight: SignPdfFontWeight,
    size: number,
    color: SignPdfRgb = INK,
  ) => {
    const x = colX + Math.max(0, (colWidth - fonts.measure(text, weight, size)) / 2);
    cursor.page.text(x, baselineY, text, { weight, size, color });
  };

  const headY = cursor.y - 10;
  drawCenteredColLine(leftX, headY, 'ĐẠI DIỆN BÊN A / PARTY A', 'bold', 9.5);
  drawCenteredColLine(rightX, headY, 'ĐẠI DIỆN BÊN B / PARTY B', 'bold', 9.5);

  const subY = headY - 12;
  drawCenteredColLine(leftX, subY, '(Ký và ghi rõ họ tên / Sign & date)', 'regular', 8, MUTED);
  drawCenteredColLine(rightX, subY, '(Ký và ghi rõ họ tên / Sign & date)', 'regular', 8, MUTED);

  const boxTop = subY - 8;
  const boxBottom = boxTop - boxHeight;
  cursor.page.rect(leftX + 8, boxBottom, colWidth - 16, boxHeight, {
    fill: BOX_BG,
    stroke: RULE,
    lineWidth: 0.6,
    dash: [3, 2],
  });
  cursor.page.rect(rightX + 8, boxBottom, colWidth - 16, boxHeight, {
    fill: BOX_BG,
    stroke: RULE,
    lineWidth: 0.6,
    dash: [3, 2],
  });

  // Genuine field tags placed strictly here after all user/AI inputs were neutralized.
  cursor.page.text(leftX + 16, boxBottom + 40, '{{signature, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(leftX + 16, boxBottom + 14, '{{date, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 40, '{{signature, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 14, '{{date, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });

  const nameStartY = boxBottom - 14;
  leftNameLines.forEach((line, idx) => drawCenteredColLine(leftX, nameStartY - idx * 12, line, 'bold', 9));
  rightNameLines.forEach((line, idx) => drawCenteredColLine(rightX, nameStartY - idx * 12, line, 'bold', 9));
  if (INTERNAL_TEAM_KINDS.has(input.templateKind)) {
    const textTagY = Math.max(MARGIN + 20, nameStartY - maxNameRows * 12);
    cursor.page.text(leftX + 16, textTagY, '{{text, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
    cursor.page.text(rightX + 16, textTagY, '{{text, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  }

  const totalPages = cursor.doc.pages.length;
  const footerLeft = `${partyAName} - ${meta.labelVi} (${contractRef})`;
  cursor.doc.pages.forEach((p, idx) => {
    p.line(MARGIN, MARGIN + 14, MARGIN + CONTENT_WIDTH, MARGIN + 14, { color: RULE, width: 0.4 });
    const clippedLeft = wrapText(fonts, footerLeft, 'regular', 7.8, CONTENT_WIDTH - 80)[0] ?? '';
    p.text(MARGIN, MARGIN + 2, clippedLeft, { weight: 'regular', size: 7.8, color: MUTED });
    const pageLabel = `Trang ${idx + 1}/${totalPages}`;
    p.text(MARGIN + CONTENT_WIDTH - fonts.measure(pageLabel, 'regular', 7.8), MARGIN + 2, pageLabel, {
      weight: 'regular',
      size: 7.8,
      color: MUTED,
    });
  });

  const bytes = cursor.doc.toBytes();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const preplacedFields = buildTwoColumnPreplacedFields({
    pageNumber: totalPages,
    leftX,
    rightX,
    colWidth,
    boxTop,
    boxBottom,
  });

  return {
    title,
    filename,
    bytes,
    sha256,
    pageCount: totalPages,
    preplacedFields,
  };
}

export interface FollowupTemplateMeta {
  readonly kind: SignFollowupTemplateKind;
  readonly relationshipKind: SignFollowupRelationshipKind;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly headingVi: string;
  readonly headingEn: string;
}

export const FOLLOWUP_CONTRACT_TEMPLATES: Readonly<Record<SignFollowupTemplateKind, FollowupTemplateMeta>> = {
  contract_renewal: {
    kind: 'contract_renewal',
    relationshipKind: 'renewal',
    labelVi: 'Gia hạn hợp đồng',
    labelEn: 'Contract Renewal',
    headingVi: 'THỎA THUẬN GIA HẠN HỢP ĐỒNG',
    headingEn: 'CONTRACT RENEWAL AGREEMENT',
  },
  contract_addendum: {
    kind: 'contract_addendum',
    relationshipKind: 'addendum',
    labelVi: 'Phụ lục sửa đổi',
    labelEn: 'Contract Addendum',
    headingVi: 'PHỤ LỤC SỬA ĐỔI HỢP ĐỒNG',
    headingEn: 'CONTRACT ADDENDUM',
  },
  contract_liquidation: {
    kind: 'contract_liquidation',
    relationshipKind: 'termination',
    labelVi: 'Thanh lý hợp đồng',
    labelEn: 'Contract Termination & Liquidation',
    headingVi: 'BIÊN BẢN THANH LÝ VÀ CHẤM DỨT HỢP ĐỒNG',
    headingEn: 'CONTRACT TERMINATION AND LIQUIDATION MINUTES',
  },
};

export function relationshipToFollowupTemplateKind(kind: SignFollowupRelationshipKind): SignFollowupTemplateKind {
  switch (kind) {
    case 'renewal':
      return 'contract_renewal';
    case 'addendum':
      return 'contract_addendum';
    case 'termination':
      return 'contract_liquidation';
  }
}

export interface FollowupContractParty {
  readonly name: string;
  readonly email?: string | null | undefined;
  readonly roleLabel?: string | null | undefined;
}

export interface FollowupContractClauseInput {
  readonly heading?: string | null | undefined;
  readonly body: string;
}

export interface FollowupContractPdfInput {
  readonly templateKind: SignFollowupTemplateKind;
  readonly title?: string | null | undefined;
  readonly parentTitle: string;
  readonly parentCertificateCode?: string | null | undefined;
  readonly parentCompletedAt?: string | null | undefined;
  readonly orgName: string;
  readonly parties: readonly FollowupContractParty[];
  readonly effectiveDate: string;
  readonly newExpiryDate?: string | null | undefined;
  readonly contractValue?: string | null | undefined;
  readonly currency: SignContractCurrency;
  readonly clauses: readonly FollowupContractClauseInput[];
}

function formatFollowupDecimalValue(rawDecimal: string, currency: SignContractCurrency): string {
  const cleaned = neutralizeContractInputText(rawDecimal);
  const dec = money(cleaned);
  if (!dec.isFinite() || dec.isNegative()) {
    throw new Error('Invalid contract decimal value');
  }
  const normalized = dec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed();
  return formatContractDecimalAmount(normalized, currency);
}

export function buildFollowupContractTitle(input: {
  templateKind: SignFollowupTemplateKind;
  parentTitle: string;
  title?: string | null | undefined;
}): string {
  const custom = input.title ? neutralizeContractInputText(input.title) : '';
  if (custom) return custom.slice(0, 280);
  const meta = FOLLOWUP_CONTRACT_TEMPLATES[input.templateKind];
  const parentClean = neutralizeContractInputText(input.parentTitle);
  return `${meta.labelVi} - ${parentClean}`.slice(0, 280);
}

export function buildFollowupContractFilename(input: {
  templateKind: SignFollowupTemplateKind;
  effectiveDate: string;
}): string {
  const slugKind = input.templateKind.replace(/_/g, '-');
  const datePart = neutralizeContractInputText(input.effectiveDate).replace(/[^0-9-]/g, '') || 'draft';
  return `${slugKind}-${datePart}.pdf`;
}

export function buildDefaultFollowupClauses(
  input: Pick<
    FollowupContractPdfInput,
    'templateKind' | 'parentTitle' | 'effectiveDate' | 'newExpiryDate' | 'contractValue' | 'currency'
  >,
): Array<{ heading: string; body: string }> {
  const parentTitle = neutralizeContractInputText(input.parentTitle);
  const effectiveDate = neutralizeContractInputText(input.effectiveDate);
  const newExpiryDate = input.newExpiryDate ? neutralizeContractInputText(input.newExpiryDate) : null;
  const formattedValue = input.contractValue
    ? formatFollowupDecimalValue(input.contractValue, input.currency)
    : null;

  switch (input.templateKind) {
    case 'contract_renewal':
      return [
        {
          heading: 'Điều 1. Gia hạn thời hạn hợp đồng (Term Extension)',
          body: newExpiryDate
            ? `Hai bên thống nhất gia hạn Hợp đồng "${parentTitle}" có hiệu lực từ ngày ${effectiveDate} đến hết ngày ${newExpiryDate}.`
            : `Hai bên thống nhất gia hạn Hợp đồng "${parentTitle}" kể từ ngày ${effectiveDate} theo điều kiện đã thỏa thuận.`,
        },
        {
          heading: 'Điều 2. Giá trị và Điều khoản kế thừa (Contract Value & Continuity)',
          body: formattedValue
            ? `Giá trị áp dụng cho kỳ gia hạn là ${formattedValue}. Các quyền, nghĩa vụ và điều khoản khác của hợp đồng gốc vẫn giữ nguyên hiệu lực.`
            : 'Các điều khoản về phạm vi công việc, đơn giá và nghĩa vụ trong hợp đồng gốc tiếp tục giữ nguyên hiệu lực trong thời gian gia hạn.',
        },
      ];
    case 'contract_addendum':
      return [
        {
          heading: 'Điều 1. Nội dung sửa đổi, bổ sung (Amendments)',
          body: `Hai bên thống nhất lập phụ lục sửa đổi, bổ sung một số điều khoản của Hợp đồng "${parentTitle}" kể từ ngày ${effectiveDate}${newExpiryDate ? ` (thời hạn hiệu lực cập nhật đến ${newExpiryDate})` : ''}.`,
        },
        {
          heading: 'Điều 2. Giá trị điều chỉnh và Hiệu lực (Adjusted Value & Effect)',
          body: formattedValue
            ? `Giá trị hợp đồng điều chỉnh được xác nhận là ${formattedValue}. Phụ lục này là bộ phận không tách rời của hợp đồng gốc.`
            : 'Phụ lục này là bộ phận không tách rời của hợp đồng gốc; mọi nội dung không sửa đổi vẫn giữ nguyên hiệu lực.',
        },
      ];
    case 'contract_liquidation':
      return [
        {
          heading: 'Điều 1. Xác nhận hoàn thành và Quyết toán (Performance & Settlement)',
          body: formattedValue
            ? `Hai bên xác nhận đã hoàn thành nghĩa vụ theo Hợp đồng "${parentTitle}" với tổng giá trị quyết toán ${formattedValue}.`
            : `Hai bên xác nhận đã hoàn thành đầy đủ nghĩa vụ bàn giao và đối chiếu công nợ theo Hợp đồng "${parentTitle}".`,
        },
        {
          heading: 'Điều 2. Chấm dứt và Thanh lý hợp đồng (Termination & Release)',
          body: `Hợp đồng "${parentTitle}" chính thức chấm dứt và được thanh lý kể từ ngày ${effectiveDate}. Các cam kết bảo mật thông tin vẫn tiếp tục có hiệu lực theo quy định của hợp đồng gốc.`,
        },
      ];
  }
}

export function renderFollowupContractPdf(
  input: FollowupContractPdfInput,
  fonts: SignPdfFontSet = signContractFonts(),
): RenderedStarterContractPdf {
  const meta = FOLLOWUP_CONTRACT_TEMPLATES[input.templateKind];
  const orgName = neutralizeContractInputText(input.orgName) || 'Ludy Organization';
  const parentTitle = neutralizeContractInputText(input.parentTitle);
  const parentCode = input.parentCertificateCode ? neutralizeContractInputText(input.parentCertificateCode) : null;
  const parentCompleted = input.parentCompletedAt
    ? neutralizeContractInputText(input.parentCompletedAt.slice(0, 10))
    : null;
  const effectiveDate = neutralizeContractInputText(input.effectiveDate);
  const newExpiryDate = input.newExpiryDate ? neutralizeContractInputText(input.newExpiryDate) : null;
  const formattedValue = input.contractValue
    ? formatFollowupDecimalValue(input.contractValue, input.currency)
    : null;

  const title = buildFollowupContractTitle({
    templateKind: input.templateKind,
    parentTitle,
    title: input.title,
  });
  const filename = buildFollowupContractFilename({
    templateKind: input.templateKind,
    effectiveDate,
  });
  const docRef = `${effectiveDate.replace(/-/g, '')}/${meta.relationshipKind.toUpperCase().slice(0, 4)}`;

  const cursor = new StarterPdfCursor(fonts, title, orgName);

  cursor.writeParagraph('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 10.5, align: 'center' });
  cursor.writeParagraph('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 9.5, align: 'center', gapAfter: 4 });
  cursor.page.line(MARGIN + 170, cursor.y + 2, MARGIN + CONTENT_WIDTH - 170, cursor.y + 2, { color: RULE, width: 0.6 });
  cursor.y -= 10;

  cursor.writeParagraph(meta.headingVi, { weight: 'bold', size: 13.5, align: 'center' });
  cursor.writeParagraph(meta.headingEn, { weight: 'regular', size: 9, color: MUTED, align: 'center', gapAfter: 2 });
  cursor.writeParagraph(`Số / Ref: ${docRef} | Ngày hiệu lực / Effective: ${effectiveDate}`, {
    weight: 'regular',
    size: 8.8,
    color: MUTED,
    align: 'center',
    gapAfter: 10,
  });

  cursor.writeParagraph('I. THAM CHIẾU HỢP ĐỒNG GỐC (PARENT CONTRACT REFERENCE)', { weight: 'bold', size: 10, gapAfter: 2 });
  cursor.writeParagraph(`Hợp đồng gốc (Parent contract): ${parentTitle}`, { weight: 'bold' });
  if (parentCode) {
    cursor.writeParagraph(`Mã chứng thư hoàn tất (Certificate code): ${parentCode}`);
  }
  if (parentCompleted) {
    cursor.writeParagraph(`Ngày hoàn tất bản gốc (Completed date): ${parentCompleted}`);
  }
  if (newExpiryDate) {
    cursor.writeParagraph(`Ngày hết hạn mới (New expiry date): ${newExpiryDate}`);
  }
  if (formattedValue) {
    cursor.writeParagraph(`Giá trị ghi nhận (Contract value): ${formattedValue}`);
  }
  cursor.y -= 6;

  cursor.writeParagraph('II. CÁC BÊN THAM GIA (PARTIES)', { weight: 'bold', size: 10, gapAfter: 2 });
  cursor.writeParagraph(`Đơn vị lập văn bản (Organization): ${orgName}`, { weight: 'bold' });
  const normalizedParties = input.parties
    .map((p) => ({
      name: neutralizeContractInputText(p.name),
      email: p.email ? neutralizeContractInputText(p.email) : '',
      roleLabel: p.roleLabel ? neutralizeContractInputText(p.roleLabel) : '',
    }))
    .filter((p) => p.name.length > 0);
  if (normalizedParties.length === 0) {
    cursor.writeParagraph('Đại diện các bên ký kết theo hợp đồng gốc (Signatories per parent contract).');
  } else {
    normalizedParties.forEach((party, idx) => {
      const rolePart = party.roleLabel ? ` (${party.roleLabel})` : '';
      const emailPart = party.email ? ` - ${party.email}` : '';
      cursor.writeParagraph(`${idx + 1}. ${party.name}${rolePart}${emailPart}`);
    });
  }
  cursor.y -= 6;

  const userClauses = input.clauses
    .slice(0, 8)
    .map((c, idx) => ({
      heading: c.heading ? neutralizeContractInputText(c.heading) : `Điều ${idx + 1}`,
      body: neutralizeContractInputText(c.body),
    }))
    .filter((c) => c.body.length > 0);
  const clauses =
    userClauses.length > 0
      ? userClauses
      : buildDefaultFollowupClauses({
          templateKind: input.templateKind,
          parentTitle,
          effectiveDate,
          newExpiryDate,
          contractValue: input.contractValue ?? null,
          currency: input.currency,
        });

  for (const clause of clauses) {
    cursor.ensureSpace(34);
    cursor.writeParagraph(clause.heading, { weight: 'bold', size: 10, gapAfter: 2 });
    cursor.writeParagraph(clause.body, { weight: 'regular', size: BODY_SIZE, gapAfter: 7 });
  }

  cursor.ensureSpace(34);
  cursor.writeParagraph(
    `Điều ${clauses.length + 1}. Hiệu lực và Chữ ký điện tử (Effectiveness & e-Signature)`,
    { weight: 'bold', size: 10, gapAfter: 2 },
  );
  cursor.writeParagraph(
    'Văn bản này được giao kết điện tử theo pháp luật Việt Nam (Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023). Hai bên thống nhất nội dung và ký xác nhận dưới đây.',
    { weight: 'regular', size: BODY_SIZE, gapAfter: 7 },
  );

  const colGap = 24;
  const colWidth = (CONTENT_WIDTH - colGap) / 2;
  const leftX = MARGIN;
  const rightX = MARGIN + colWidth + colGap;

  const partyALabel = normalizedParties[0]?.name || orgName;
  const partyBLabel = normalizedParties[1]?.name || 'ĐẠI DIỆN BÊN B';
  const leftNameLines = wrapText(fonts, partyALabel, 'bold', 9, colWidth - 16);
  const rightNameLines = wrapText(fonts, partyBLabel, 'bold', 9, colWidth - 16);
  const maxNameRows = Math.max(leftNameLines.length, rightNameLines.length);

  const boxHeight = 76;
  const totalSigBlockHeight = 14 + 13 + 12 + 8 + boxHeight + 16 + maxNameRows * 12 + 10;
  cursor.ensureSpace(totalSigBlockHeight);
  cursor.y -= 10;

  const drawCenteredColLine = (
    colX: number,
    baselineY: number,
    text: string,
    weight: SignPdfFontWeight,
    size: number,
    color: SignPdfRgb = INK,
  ) => {
    const x = colX + Math.max(0, (colWidth - fonts.measure(text, weight, size)) / 2);
    cursor.page.text(x, baselineY, text, { weight, size, color });
  };

  const headY = cursor.y - 10;
  drawCenteredColLine(leftX, headY, 'ĐẠI DIỆN BÊN A / PARTY A', 'bold', 9.5);
  drawCenteredColLine(rightX, headY, 'ĐẠI DIỆN BÊN B / PARTY B', 'bold', 9.5);

  const subY = headY - 12;
  drawCenteredColLine(leftX, subY, '(Ký và ghi rõ họ tên / Sign & date)', 'regular', 8, MUTED);
  drawCenteredColLine(rightX, subY, '(Ký và ghi rõ họ tên / Sign & date)', 'regular', 8, MUTED);

  const boxTop = subY - 8;
  const boxBottom = boxTop - boxHeight;
  cursor.page.rect(leftX + 8, boxBottom, colWidth - 16, boxHeight, {
    fill: BOX_BG,
    stroke: RULE,
    lineWidth: 0.6,
    dash: [3, 2],
  });
  cursor.page.rect(rightX + 8, boxBottom, colWidth - 16, boxHeight, {
    fill: BOX_BG,
    stroke: RULE,
    lineWidth: 0.6,
    dash: [3, 2],
  });

  // Genuine field tags placed strictly here after all user/AI inputs were neutralized.
  cursor.page.text(leftX + 16, boxBottom + 40, '{{signature, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(leftX + 16, boxBottom + 14, '{{date, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 40, '{{signature, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 14, '{{date, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });

  const nameStartY = boxBottom - 14;
  leftNameLines.forEach((line, idx) => drawCenteredColLine(leftX, nameStartY - idx * 12, line, 'bold', 9));
  rightNameLines.forEach((line, idx) => drawCenteredColLine(rightX, nameStartY - idx * 12, line, 'bold', 9));

  const totalPages = cursor.doc.pages.length;
  const footerLeft = `${orgName} - ${meta.labelVi} (${docRef})`;
  cursor.doc.pages.forEach((p, idx) => {
    p.line(MARGIN, MARGIN + 14, MARGIN + CONTENT_WIDTH, MARGIN + 14, { color: RULE, width: 0.4 });
    const clippedLeft = wrapText(fonts, footerLeft, 'regular', 7.8, CONTENT_WIDTH - 80)[0] ?? '';
    p.text(MARGIN, MARGIN + 2, clippedLeft, { weight: 'regular', size: 7.8, color: MUTED });
    const pageLabel = `Trang ${idx + 1}/${totalPages}`;
    p.text(MARGIN + CONTENT_WIDTH - fonts.measure(pageLabel, 'regular', 7.8), MARGIN + 2, pageLabel, {
      weight: 'regular',
      size: 7.8,
      color: MUTED,
    });
  });

  const bytes = cursor.doc.toBytes();
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const preplacedFields = buildTwoColumnPreplacedFields({
    pageNumber: totalPages,
    leftX,
    rightX,
    colWidth,
    boxTop,
    boxBottom,
  });

  return {
    title,
    filename,
    bytes,
    sha256,
    pageCount: totalPages,
    preplacedFields,
  };
}
