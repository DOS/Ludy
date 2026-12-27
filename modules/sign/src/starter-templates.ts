// SPDX-License-Identifier: AGPL-3.0-only
// Offline Vietnam SME starter template library for eSign Wave 37A-1 (Slice 103, #11263):
// 10 curated Vietnamese SME contract templates with realistic, non-overclaiming Vietnamese legal structure,
// {{variable}} placeholders, pre-placed signature/date/text fields, and pure-TypeScript A4 PDF rendering
// via modules/sign/src/pdf/writer.ts (zero external network calls, 100% AI-off parity).
import { createHash } from 'node:crypto';
import type {
  SignStarterTemplateKind,
  SignVnSmeStarterCategory,
  SignVnSmeStarterItem,
  SignVnSmeStarterKey,
  SignVnSmeStarterVariable,
} from '@ludy/kernel-contract';
import { signContractFonts, type SignPdfFontSet, type SignPdfFontWeight } from './pdf/fonts.ts';
import {
  SIGN_PDF_A4_HEIGHT,
  SIGN_PDF_A4_WIDTH,
  SignPdfDocument,
  type SignPdfPage,
  type SignPdfRgb,
} from './pdf/writer.ts';

export interface VnSmeStarterRole {
  readonly roleKey: 'r1' | 'r2';
  readonly roleLabel: string;
  readonly headingVi: string;
}

export interface VnSmeStarterClause {
  readonly heading: string;
  readonly body: string;
}

export interface VnSmeStarterPreplacedField {
  readonly roleKey: 'r1' | 'r2';
  readonly fieldType: 'signature' | 'date' | 'text';
  readonly pageNumber: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly wNorm: number;
  readonly hNorm: number;
  readonly label: string;
  readonly required: boolean;
  readonly fontSizePt?: number | undefined;
}

export interface VnSmeStarterDefinition {
  readonly key: SignVnSmeStarterKey;
  readonly title: string;
  readonly titleEn: string;
  readonly headingVi: string;
  readonly headingEn: string;
  readonly category: SignVnSmeStarterCategory;
  readonly description: string;
  readonly descriptionEn: string;
  readonly legalBasis: string;
  readonly disclaimerVi: string;
  readonly disclaimerEn: string;
  readonly drafterKind: SignStarterTemplateKind;
  readonly roles: readonly [VnSmeStarterRole, VnSmeStarterRole];
  readonly variables: readonly SignVnSmeStarterVariable[];
  readonly clauses: readonly VnSmeStarterClause[];
}

export interface VnSmeStarterBlankCheck {
  readonly blankVariables: string[];
  readonly blankClauses: string[];
  readonly filledCount: number;
  readonly totalCount: number;
}

export interface RenderedVnSmeStarterPdf {
  readonly key: SignVnSmeStarterKey;
  readonly title: string;
  readonly filename: string;
  readonly bytes: Uint8Array;
  readonly sha256: string;
  readonly pageCount: number;
  readonly pageDimensions: Array<{ page: number; widthPt: number; heightPt: number }>;
  readonly preplacedFields: VnSmeStarterPreplacedField[];
  readonly blankVariables: string[];
  readonly blankClauses: string[];
}

const GENERAL_SME_DISCLAIMER_VI =
  'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu. Vui lòng rà soát các điều khoản và giá trị trước khi ký kết.';
const GENERAL_SME_DISCLAIMER_EN =
  'Notice: Reference template for Vietnam SMEs; does not constitute legal advice. Review all clauses and commercial values before signing.';

const NON_LABOR_HR_DISCLAIMER_VI =
  'Lưu ý pháp lý: Mẫu này là hợp đồng dịch vụ / cộng tác viên dân sự theo Bộ luật Dân sự 2015, KHÔNG phải Hợp đồng lao động (hr_contract) theo Bộ luật Lao động 2019. Nếu phát sinh quan hệ lao động có quản lý, điều hành và trả lương định kỳ, doanh nghiệp cần lập Hợp đồng lao động chuẩn theo quy định pháp luật.';
const NON_LABOR_HR_DISCLAIMER_EN =
  'Statutory notice: This is a civil service/contractor agreement under Vietnam Civil Code 2015, NOT a statutory labor contract (hr_contract) under the Labor Code 2019. Use an official labor contract where an employment relationship applies.';

const COMMON_PARTY_VARS: readonly SignVnSmeStarterVariable[] = [
  {
    key: 'ten_ben_a',
    labelVi: 'Tên Bên A (Doanh nghiệp của bạn)',
    labelEn: 'Party A name (Your organization)',
    required: true,
    example: 'Công ty TNHH Minh Phát',
    sourceHint: 'org_name',
  },
  {
    key: 'mst_ben_a',
    labelVi: 'Mã số thuế Bên A',
    labelEn: 'Party A tax code',
    required: false,
    example: '0312345678',
    sourceHint: 'org_tax_code',
  },
  {
    key: 'dia_chi_ben_a',
    labelVi: 'Địa chỉ Bên A',
    labelEn: 'Party A address',
    required: false,
    example: '12 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh',
    sourceHint: 'org_address',
  },
  {
    key: 'dai_dien_ben_a',
    labelVi: 'Người đại diện Bên A',
    labelEn: 'Party A representative',
    required: true,
    example: 'Nguyễn Văn An',
    sourceHint: 'org_representative',
  },
  {
    key: 'ten_ben_b',
    labelVi: 'Tên Bên B (Đối tác / Khách hàng)',
    labelEn: 'Party B name (Counterparty)',
    required: true,
    example: 'Công ty Cổ phần Phương Nam',
    sourceHint: 'crm_company',
  },
  {
    key: 'mst_ben_b',
    labelVi: 'Mã số thuế / CCCD Bên B',
    labelEn: 'Party B tax code / ID',
    required: false,
    example: '0109876543',
    sourceHint: 'crm_tax_code',
  },
  {
    key: 'dia_chi_ben_b',
    labelVi: 'Địa chỉ Bên B',
    labelEn: 'Party B address',
    required: false,
    example: '88 Láng Hạ, Đống Đa, Hà Nội',
    sourceHint: 'crm_address',
  },
  {
    key: 'dai_dien_ben_b',
    labelVi: 'Người đại diện Bên B',
    labelEn: 'Party B representative',
    required: true,
    example: 'Trần Thị Bình',
    sourceHint: 'crm_contact',
  },
];

export const VN_SME_STARTER_TEMPLATES: readonly VnSmeStarterDefinition[] = [
  {
    key: 'service_agreement',
    title: 'Hợp đồng cung cấp dịch vụ',
    titleEn: 'Service Agreement',
    headingVi: 'HỢP ĐỒNG CUNG CẤP DỊCH VỤ',
    headingEn: 'SERVICE AGREEMENT',
    category: 'commercial',
    description:
      'Mẫu hợp đồng cung cấp dịch vụ B2B chuẩn Bộ luật Dân sự 2015: phạm vi công việc, tiến độ, phí dịch vụ, nghiệm thu và bảo mật.',
    descriptionEn:
      'Standard B2B service agreement under Vietnam Civil Code 2015 covering scope, milestones, service fees, acceptance, and confidentiality.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'service_agreement',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Bên sử dụng dịch vụ)', headingVi: 'ĐẠI DIỆN BÊN A' },
      { roleKey: 'r2', roleLabel: 'Bên B (Bên cung cấp dịch vụ)', headingVi: 'ĐẠI DIỆN BÊN B' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_hop_dong',
        labelVi: 'Số hợp đồng',
        labelEn: 'Contract number',
        required: false,
        example: '01/2026/HĐDV',
        sourceHint: 'manual',
      },
      {
        key: 'pham_vi_dich_vu',
        labelVi: 'Phạm vi và nội dung dịch vụ',
        labelEn: 'Scope of services',
        required: true,
        example: 'Thiết kế và vận hành website doanh nghiệp trong 06 tháng',
        sourceHint: 'manual',
      },
      {
        key: 'gia_tri_hop_dong',
        labelVi: 'Giá trị hợp đồng (VND)',
        labelEn: 'Contract value (VND)',
        required: true,
        example: '45.000.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày hiệu lực',
        labelEn: 'Effective date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Nội dung và phạm vi dịch vụ',
        body: 'Bên B đồng ý cung cấp cho Bên A dịch vụ: {{pham_vi_dich_vu}}. Hợp đồng số {{so_hop_dong}} có hiệu lực từ ngày {{ngay_hieu_luc}}. Hai bên thực hiện công việc đúng tiêu chuẩn chất lượng và tiến độ đã thống nhất bằng văn bản hoặc phụ lục đính kèm.',
      },
      {
        heading: 'Điều 2. Phí dịch vụ, thuế GTGT và phương thức thanh toán',
        body: 'Tổng giá trị hợp đồng là {{gia_tri_hop_dong}} (chưa hoặc đã bao gồm thuế GTGT theo thỏa thuận xuất hóa đơn điện tử hợp lệ). Bên A thanh toán bằng chuyển khoản ngân hàng trong vòng 07 ngày làm việc kể từ ngày nhận đủ biên bản nghiệm thu và hóa đơn điện tử.',
      },
      {
        heading: 'Điều 3. Nghiệm thu, quyền và nghĩa vụ của các bên',
        body: 'Bên A có trách nhiệm cung cấp thông tin, tài liệu cần thiết kịp thời và nghiệm thu kết quả trong vòng 05 ngày làm việc kể từ khi Bên B bàn giao. Bên B đảm bảo tiến độ, chất lượng dịch vụ và chịu trách nhiệm bảo mật mọi thông tin nhận được từ Bên A.',
      },
      {
        heading: 'Điều 4. Giải quyết tranh chấp và hiệu lực điện tử',
        body: 'Mọi tranh chấp phát sinh được ưu tiên giải quyết bằng thương lượng trong vòng 15 ngày. Nếu không đạt thỏa thuận, tranh chấp được đưa ra Tòa án có thẩm quyền tại Việt Nam. Văn bản ký điện tử theo Luật Giao dịch điện tử 2023 có giá trị pháp lý như bản giấy.',
      },
    ],
  },
  {
    key: 'nda_mutual',
    title: 'Thỏa thuận bảo mật thông tin (NDA)',
    titleEn: 'Mutual Non-Disclosure Agreement (NDA)',
    headingVi: 'THỎA THUẬN BẢO MẬT THÔNG TIN (NDA)',
    headingEn: 'MUTUAL NON-DISCLOSURE AGREEMENT',
    category: 'confidentiality',
    description:
      'Thỏa thuận bảo mật hai chiều cho báo giá, dữ liệu khách hàng, tài liệu kỹ thuật và thảo luận hợp tác giữa hai doanh nghiệp.',
    descriptionEn:
      'Mutual NDA protecting pricing, customer data, technical documentation, and business partnership discussions.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Sở hữu trí tuệ và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'nda_mutual',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Bên tiết lộ / nhận thông tin)', headingVi: 'ĐẠI DIỆN BÊN A' },
      { roleKey: 'r2', roleLabel: 'Bên B (Bên nhận / tiết lộ thông tin)', headingVi: 'ĐẠI DIỆN BÊN B' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'muc_dich_trao_doi',
        labelVi: 'Mục đích trao đổi thông tin',
        labelEn: 'Purpose of disclosure',
        required: true,
        example: 'Đánh giá hợp tác triển khai dự án phần mềm và báo giá dịch vụ',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_bao_mat',
        labelVi: 'Thời hạn bảo mật',
        labelEn: 'Confidentiality period',
        required: true,
        example: '24 tháng kể từ ngày chấm dứt trao đổi',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày hiệu lực',
        labelEn: 'Effective date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Định nghĩa thông tin bảo mật và mục đích sử dụng',
        body: 'Thông tin bảo mật bao gồm toàn bộ dữ liệu kinh doanh, tài chính, mã nguồn, danh sách khách hàng, bảng giá và tài liệu kỹ thuật được một bên cung cấp cho bên kia phục vụ mục đích: {{muc_dich_trao_doi}}. Thỏa thuận có hiệu lực từ ngày {{ngay_hieu_luc}}.',
      },
      {
        heading: 'Điều 2. Nghĩa vụ bảo mật và giới hạn tiếp cận',
        body: 'Bên nhận cam kết chỉ sử dụng thông tin bảo mật cho đúng mục đích nêu tại Điều 1, không tiết lộ cho bên thứ ba nếu chưa có sự đồng ý bằng văn bản của bên tiết lộ, và chỉ chia sẻ nội bộ cho nhân sự cần thiết chịu ràng buộc bảo mật tương đương.',
      },
      {
        heading: 'Điều 3. Ngoại lệ bảo mật và hoàn trả dữ liệu',
        body: 'Nghĩa vụ bảo mật không áp dụng đối với thông tin đã công khai hợp pháp hoặc buộc phải cung cấp theo yêu cầu của cơ quan nhà nước có thẩm quyền. Khi chấm dứt hợp tác, bên nhận hoàn trả hoặc xóa vĩnh viễn toàn bộ bản sao thông tin bảo mật theo yêu cầu.',
      },
      {
        heading: 'Điều 4. Thời hạn bảo mật và trách nhiệm vi phạm',
        body: 'Nghĩa vụ bảo mật duy trì hiệu lực trong suốt thời gian trao đổi và kéo dài thêm {{thoi_han_bao_mat}}. Bên vi phạm có trách nhiệm chấm dứt ngay hành vi tiết lộ trái phép và bồi thường thiệt hại thực tế phát sinh theo quy định pháp luật Việt Nam.',
      },
    ],
  },
  {
    key: 'quote_order',
    title: 'Báo giá kèm điều khoản chốt đơn',
    titleEn: 'Quote with Order Confirmation Terms',
    headingVi: 'BÁO GIÁ KÈM ĐIỀU KHOẢN CHỐT ĐƠN',
    headingEn: 'QUOTATION & ORDER CONFIRMATION',
    category: 'sales',
    description:
      'Báo giá thương mại có giá trị xác nhận đơn đặt hàng khi khách hàng ký điện tử: hạng mục, đơn giá, tiến độ giao và tạm ứng.',
    descriptionEn:
      'Commercial quotation serving as a binding order confirmation once e-signed: scope, pricing, delivery schedule, and deposit.',
    legalBasis: 'Luật Thương mại 2005, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'service_agreement',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên báo giá (Nhà cung cấp)', headingVi: 'ĐẠI DIỆN BÊN BÁO GIÁ' },
      { roleKey: 'r2', roleLabel: 'Bên chốt đơn (Khách hàng)', headingVi: 'ĐẠI DIỆN KHÁCH HÀNG' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_bao_gia',
        labelVi: 'Số báo giá',
        labelEn: 'Quote number',
        required: false,
        example: 'BG-2026-018',
        sourceHint: 'manual',
      },
      {
        key: 'hang_muc_bao_gia',
        labelVi: 'Danh mục sản phẩm / dịch vụ',
        labelEn: 'Quoted items or services',
        required: true,
        example: 'Gói triển khai hệ thống và đào tạo sử dụng (01 gói)',
        sourceHint: 'manual',
      },
      {
        key: 'tong_gia_tri',
        labelVi: 'Tổng giá trị báo giá (VND)',
        labelEn: 'Total quote amount (VND)',
        required: true,
        example: '28.500.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'dieu_kien_thanh_toan',
        labelVi: 'Điều kiện tạm ứng & thanh toán',
        labelEn: 'Deposit & payment terms',
        required: true,
        example: 'Tạm ứng 50% khi chốt đơn, 50% khi bàn giao nghiệm thu',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày phát hành báo giá',
        labelEn: 'Quote date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Chi tiết hạng mục và giá trị báo giá',
        body: 'Theo Báo giá số {{so_bao_gia}} ngày {{ngay_hieu_luc}}, Bên A cung cấp cho Bên B hạng mục: {{hang_muc_bao_gia}} với tổng giá trị là {{tong_gia_tri}}. Báo giá có hiệu lực xác nhận trong vòng 15 ngày kể từ ngày phát hành.',
      },
      {
        heading: 'Điều 2. Điều khoản thanh toán và hóa đơn điện tử',
        body: 'Phương thức thanh toán: {{dieu_kien_thanh_toan}}. Mọi khoản thanh toán được thực hiện bằng chuyển khoản vào tài khoản doanh nghiệp của Bên A. Bên A phát hành hóa đơn GTGT điện tử hợp lệ theo quy định hiện hành.',
      },
      {
        heading: 'Điều 3. Thời gian giao hàng, nghiệm thu và bảo hành',
        body: 'Bên A triển khai hoặc giao hàng ngay sau khi nhận được xác nhận chốt đơn và khoản tạm ứng (nếu có). Hai bên xác nhận hoàn tất qua biên bản bàn giao hoặc email nghiệm thu trong vòng 05 ngày làm việc.',
      },
      {
        heading: 'Điều 4. Giá trị pháp lý khi chốt đơn điện tử',
        body: 'Khi đại diện hai bên ký xác nhận bên dưới, Báo giá này có giá trị như đơn đặt hàng chính thức ràng buộc quyền và nghĩa vụ của hai bên theo Luật Thương mại 2005 và Luật Giao dịch điện tử 2023.',
      },
    ],
  },
  {
    key: 'acceptance_handover',
    title: 'Biên bản nghiệm thu và bàn giao',
    titleEn: 'Acceptance and Handover Minutes',
    headingVi: 'BIÊN BẢN NGHIỆM THU VÀ BÀN GIAO',
    headingEn: 'ACCEPTANCE & HANDOVER MINUTES',
    category: 'handover',
    description:
      'Xác nhận hoàn thành khối lượng công việc, sản phẩm bàn giao và làm căn cứ xuất hóa đơn GTGT, thanh toán đúng hạn.',
    descriptionEn:
      'Confirms completed deliverables and handover quality as the basis for VAT invoicing and payment release.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'acceptance_minutes',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Bên nghiệm thu)', headingVi: 'ĐẠI DIỆN BÊN NGHIỆM THU' },
      { roleKey: 'r2', roleLabel: 'Bên B (Bên bàn giao)', headingVi: 'ĐẠI DIỆN BÊN BÀN GIAO' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_hop_dong_goc',
        labelVi: 'Số hợp đồng / đơn hàng gốc',
        labelEn: 'Reference contract number',
        required: true,
        example: '01/2026/HĐDV',
        sourceHint: 'manual',
      },
      {
        key: 'hang_muc_ban_giao',
        labelVi: 'Hạng mục nghiệm thu và bàn giao',
        labelEn: 'Delivered & accepted items',
        required: true,
        example: 'Hoàn tất giai đoạn 1: thiết kế giao diện và tài liệu hướng dẫn',
        sourceHint: 'manual',
      },
      {
        key: 'gia_tri_nghiem_thu',
        labelVi: 'Giá trị nghiệm thu thanh toán (VND)',
        labelEn: 'Accepted value (VND)',
        required: true,
        example: '22.500.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_nghiem_thu',
        labelVi: 'Ngày nghiệm thu',
        labelEn: 'Acceptance date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Căn cứ và nội dung bàn giao',
        body: 'Căn cứ Hợp đồng / Đơn hàng số {{so_hop_dong_goc}}, vào ngày {{ngay_nghiem_thu}}, hai bên cùng tiến hành kiểm tra, nghiệm thu và bàn giao hạng mục: {{hang_muc_ban_giao}}.',
      },
      {
        heading: 'Điều 2. Kết quả kiểm tra chất lượng và số lượng',
        body: 'Bên A xác nhận Bên B đã bàn giao đầy đủ sản phẩm, tài liệu và khối lượng công việc đúng yêu cầu kỹ thuật, tiến độ và chất lượng theo thỏa thuận. Hai bên thống nhất nghiệm thu đạt yêu cầu.',
      },
      {
        heading: 'Điều 3. Xác nhận giá trị thanh toán và xuất hóa đơn',
        body: 'Giá trị nghiệm thu đợt này là {{gia_tri_nghiem_thu}}. Biên bản này là căn cứ để Bên B xuất hóa đơn GTGT điện tử và Bên A thực hiện thanh toán đúng thời hạn đã cam kết tại hợp đồng gốc.',
      },
    ],
  },
  {
    key: 'office_lease',
    title: 'Hợp đồng thuê văn phòng / mặt bằng',
    titleEn: 'Office / Premises Lease Agreement',
    headingVi: 'HỢP ĐỒNG THUÊ VĂN PHÒNG / MẶT BẰNG',
    headingEn: 'OFFICE & PREMISES LEASE AGREEMENT',
    category: 'lease',
    description:
      'Mẫu hợp đồng thuê văn phòng hoặc mặt bằng kinh doanh cho SME: diện tích, tiền thuê, đặt cọc, điện nước và thông báo chấm dứt.',
    descriptionEn:
      'SME office or commercial premises lease covering area, monthly rent, security deposit, utilities, and termination notice.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Kinh doanh bất động sản và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'office_house_lease',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Bên cho thuê)', headingVi: 'ĐẠI DIỆN BÊN CHO THUÊ' },
      { roleKey: 'r2', roleLabel: 'Bên B (Bên thuê)', headingVi: 'ĐẠI DIỆN BÊN THUÊ' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'dia_chi_mat_bang',
        labelVi: 'Địa chỉ và diện tích mặt bằng thuê',
        labelEn: 'Leased premises address & area',
        required: true,
        example: 'Tầng 4, số 25 Lê Lợi, Quận 1, TP. HCM (diện tích 65 m2)',
        sourceHint: 'manual',
      },
      {
        key: 'tien_thue_thang',
        labelVi: 'Tiền thuê hàng tháng (VND)',
        labelEn: 'Monthly rent (VND)',
        required: true,
        example: '25.000.000 VND/tháng',
        sourceHint: 'manual',
      },
      {
        key: 'tien_dat_coc',
        labelVi: 'Số tiền đặt cọc (VND)',
        labelEn: 'Security deposit (VND)',
        required: true,
        example: '50.000.000 VND (tương đương 02 tháng tiền thuê)',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_thue',
        labelVi: 'Thời hạn thuê và ngày bắt đầu',
        labelEn: 'Lease term & start date',
        required: true,
        example: '12 tháng kể từ ngày 2026-12-21',
        sourceHint: 'manual',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Đối tượng cho thuê và mục đích sử dụng',
        body: 'Bên A đồng ý cho Bên B thuê mặt bằng tại: {{dia_chi_mat_bang}} để làm văn phòng làm việc và hoạt động kinh doanh hợp pháp. Thời hạn thuê là {{thoi_han_thue}}.',
      },
      {
        heading: 'Điều 2. Giá thuê, đặt cọc và chi phí vận hành',
        body: 'Giá thuê cố định là {{tien_thue_thang}}, thanh toán định kỳ vào ngày 05 hàng tháng. Bên B đặt cọc cho Bên A số tiền {{tien_dat_coc}} để đảm bảo thực hiện hợp đồng; tiền cọc được hoàn trả trong vòng 15 ngày sau khi bàn giao lại mặt bằng và thanh toán đủ công nợ điện, nước, dịch vụ.',
      },
      {
        heading: 'Điều 3. Bàn giao hiện trạng, bảo trì và sửa chữa',
        body: 'Bên A đảm bảo quyền cho thuê hợp pháp và bàn giao mặt bằng đúng hiện trạng. Bên B sử dụng đúng mục đích, tuân thủ quy định phòng cháy chữa cháy và chỉ cải tạo kết cấu khi được Bên A chấp thuận bằng văn bản.',
      },
      {
        heading: 'Điều 4. Chấm dứt hợp đồng trước hạn và bất khả kháng',
        body: 'Bên muốn chấm dứt hợp đồng trước hạn phải thông báo bằng văn bản trước ít nhất 30 ngày. Trường hợp bất khả kháng theo Bộ luật Dân sự 2015, hai bên cùng thương lượng điều chỉnh hoặc chấm dứt hợp đồng mà không áp dụng phạt vi phạm.',
      },
    ],
  },
  {
    key: 'freelancer_contract',
    title: 'Hợp đồng cộng tác viên / freelancer',
    titleEn: 'Freelancer / Independent Contractor Agreement',
    headingVi: 'HỢP ĐỒNG CỘNG TÁC VIÊN / DỊCH VỤ ĐỘC LẬP',
    headingEn: 'INDEPENDENT FREELANCER AGREEMENT',
    category: 'freelance',
    description:
      'Hợp đồng giao khoán dịch vụ cho cộng tác viên độc lập: đầu việc bàn giao, thù lao, khấu trừ thuế TNCN 10% và quyền sở hữu sản phẩm.',
    descriptionEn:
      'Independent contractor agreement with deliverables, fee, 10% Vietnam PIT withholding note, and IP ownership assignment.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thuế thu nhập cá nhân và Luật Giao dịch điện tử 2023',
    disclaimerVi: NON_LABOR_HR_DISCLAIMER_VI,
    disclaimerEn: NON_LABOR_HR_DISCLAIMER_EN,
    drafterKind: 'freelancer_contract',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Doanh nghiệp thuê khoán)', headingVi: 'ĐẠI DIỆN BÊN A' },
      { roleKey: 'r2', roleLabel: 'Bên B (Cộng tác viên độc lập)', headingVi: 'BÊN B (CỘNG TÁC VIÊN)' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'dau_viec_ban_giao',
        labelVi: 'Đầu việc và sản phẩm bàn giao',
        labelEn: 'Deliverables & scope',
        required: true,
        example: 'Thiết kế bộ nhận diện thương hiệu và 10 ấn phẩm truyền thông',
        sourceHint: 'manual',
      },
      {
        key: 'thu_lao_khoan',
        labelVi: 'Thù lao khoán (VND)',
        labelEn: 'Contractor fee (VND)',
        required: true,
        example: '15.000.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày bắt đầu',
        labelEn: 'Start date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Phạm vi công việc và tính chất dân sự độc lập',
        body: 'Bên B nhận thực hiện độc lập các đầu việc: {{dau_viec_ban_giao}} bắt đầu từ ngày {{ngay_hieu_luc}}. Hai bên xác nhận đây là hợp đồng dịch vụ dân sự theo Bộ luật Dân sự 2015, không phải hợp đồng lao động (hr_contract) theo Bộ luật Lao động 2019; Bên B tự chủ thời gian, phương tiện và chịu trách nhiệm về kết quả bàn giao.',
      },
      {
        heading: 'Điều 2. Thù lao và nghĩa vụ khấu trừ thuế TNCN',
        body: 'Tổng thù lao khoán là {{thu_lao_khoan}}, thanh toán sau khi Bên A nghiệm thu sản phẩm bàn giao. Bên A thực hiện khấu trừ thuế thu nhập cá nhân 10% tại nguồn đối với khoản chi trả từ 2.000.000 VND trở lên theo quy định thuế hiện hành (trừ trường hợp Bên B có cam kết miễn khấu trừ hợp lệ) và cấp chứng từ khấu trừ thuế.',
      },
      {
        heading: 'Điều 3. Quyền sở hữu trí tuệ và bảo mật',
        body: 'Sau khi Bên A thanh toán đầy đủ thù lao, toàn bộ quyền sở hữu và quyền khai thác đối với sản phẩm tạo ra theo hợp đồng thuộc về Bên A. Bên B cam kết sản phẩm không xâm phạm bản quyền bên thứ ba và bảo mật toàn bộ thông tin nội bộ của Bên A.',
      },
    ],
  },
  {
    key: 'renewal_addendum',
    title: 'Phụ lục gia hạn hợp đồng',
    titleEn: 'Contract Renewal Addendum',
    headingVi: 'PHỤ LỤC GIA HẠN HỢP ĐỒNG',
    headingEn: 'CONTRACT RENEWAL ADDENDUM',
    category: 'amendment',
    description:
      'Phụ lục kéo dài thời hạn thực hiện hợp đồng gốc, cập nhật ngày hết hạn mới và mức giá điều chỉnh (nếu có) mà không cần ký lại toàn bộ.',
    descriptionEn:
      'Extends the term of an existing contract with updated expiry date and optional fee adjustment while preserving original clauses.',
    legalBasis: 'Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'service_agreement',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Chủ hợp đồng)', headingVi: 'ĐẠI DIỆN BÊN A' },
      { roleKey: 'r2', roleLabel: 'Bên B (Đối tác)', headingVi: 'ĐẠI DIỆN BÊN B' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_hop_dong_goc',
        labelVi: 'Số hợp đồng gốc được gia hạn',
        labelEn: 'Parent contract number',
        required: true,
        example: '01/2025/HĐDV',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_het_han_moi',
        labelVi: 'Ngày hết hạn mới sau gia hạn',
        labelEn: 'New expiry date',
        required: true,
        example: '2027-12-31',
        sourceHint: 'manual',
      },
      {
        key: 'dieu_chinh_gia_tri',
        labelVi: 'Giá trị / điều chỉnh áp dụng cho kỳ gia hạn',
        labelEn: 'Renewal fee or adjustments',
        required: false,
        example: 'Giữ nguyên đơn giá 45.000.000 VND như hợp đồng gốc',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày hiệu lực phụ lục',
        labelEn: 'Addendum effective date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Gia hạn thời hạn thực hiện hợp đồng gốc',
        body: 'Hai bên thống nhất gia hạn Hợp đồng gốc số {{so_hop_dong_goc}} kể từ ngày {{ngay_hieu_luc}} cho đến hết ngày {{ngay_het_han_moi}}.',
      },
      {
        heading: 'Điều 2. Điều chỉnh giá trị và điều kiện thương mại',
        body: 'Mức giá và điều kiện áp dụng trong thời gian gia hạn: {{dieu_chinh_gia_tri}}. Nếu không có thay đổi khác, lịch thanh toán và quy trình nghiệm thu tiếp tục áp dụng theo hợp đồng gốc.',
      },
      {
        heading: 'Điều 3. Hiệu lực của phụ lục',
        body: 'Phụ lục này là một bộ phận không tách rời của Hợp đồng gốc số {{so_hop_dong_goc}}. Các điều khoản khác không đề cập tại phụ lục này vẫn giữ nguyên giá trị thi hành đối với hai bên.',
      },
    ],
  },
  {
    key: 'liquidation_minutes',
    title: 'Biên bản thanh lý hợp đồng',
    titleEn: 'Contract Liquidation Minutes',
    headingVi: 'BIÊN BẢN THANH LÝ HỢP ĐỒNG',
    headingEn: 'CONTRACT LIQUIDATION MINUTES',
    category: 'handover',
    description:
      'Chốt hoàn thành nghĩa vụ, đối chiếu số tiền đã thanh toán và công nợ còn lại, chấm dứt hợp đồng rõ ràng cho kế toán và đối tác.',
    descriptionEn:
      'Confirms obligation completion, reconciles paid amounts and final balance, and cleanly closes the contract.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'liquidation_minutes',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A', headingVi: 'ĐẠI DIỆN BÊN A' },
      { roleKey: 'r2', roleLabel: 'Bên B', headingVi: 'ĐẠI DIỆN BÊN B' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_hop_dong_goc',
        labelVi: 'Số hợp đồng gốc cần thanh lý',
        labelEn: 'Contract number to liquidate',
        required: true,
        example: '01/2026/HĐDV',
        sourceHint: 'manual',
      },
      {
        key: 'tong_gia_tri_quyet_toan',
        labelVi: 'Tổng giá trị quyết toán (VND)',
        labelEn: 'Total settled value (VND)',
        required: true,
        example: '45.000.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'so_tien_con_lai',
        labelVi: 'Số tiền còn phải thanh toán (VND)',
        labelEn: 'Remaining payable balance (VND)',
        required: true,
        example: '0 VND (đã thanh toán đủ 100%)',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_thanh_ly',
        labelVi: 'Ngày lập biên bản thanh lý',
        labelEn: 'Liquidation date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Xác nhận hoàn thành nghĩa vụ hợp đồng',
        body: 'Vào ngày {{ngay_thanh_ly}}, hai bên cùng xác nhận đã hoàn tất toàn bộ nghĩa vụ cung cấp, bàn giao và nghiệm thu theo Hợp đồng số {{so_hop_dong_goc}}.',
      },
      {
        heading: 'Điều 2. Đối chiếu quyết toán tài chính và công nợ',
        body: 'Tổng giá trị quyết toán của hợp đồng là {{tong_gia_tri_quyet_toan}}. Số tiền còn lại phải thanh toán sau đối chiếu là {{so_tien_con_lai}}. Nếu còn số dư thanh toán, bên có nghĩa vụ hoàn tất chuyển khoản trong vòng 07 ngày làm việc kể từ ngày ký biên bản này.',
      },
      {
        heading: 'Điều 3. Chấm dứt hiệu lực hợp đồng',
        body: 'Hợp đồng số {{so_hop_dong_goc}} chính thức chấm dứt và được thanh lý sau khi hoàn tất nghĩa vụ tài chính nêu tại Điều 2. Các cam kết bảo mật và bảo hành (nếu có) vẫn tiếp tục có hiệu lực theo thỏa thuận gốc.',
      },
    ],
  },
  {
    key: 'goods_purchase',
    title: 'Hợp đồng mua bán hàng hóa',
    titleEn: 'Goods Sale & Purchase Agreement',
    headingVi: 'HỢP ĐỒNG MUA BÁN HÀNG HÓA',
    headingEn: 'GOODS SALE & PURCHASE AGREEMENT',
    category: 'commercial',
    description:
      'Hợp đồng mua bán hàng hóa theo Luật Thương mại 2005: quy cách hàng hóa, địa điểm giao nhận, thuế GTGT, hóa đơn điện tử và bảo hành.',
    descriptionEn:
      'Goods sale & purchase contract under Commercial Law 2005 covering specifications, delivery, VAT/e-invoice, and warranty.',
    legalBasis: 'Luật Thương mại 2005, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'goods_purchase',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên A (Bên mua)', headingVi: 'ĐẠI DIỆN BÊN MUA' },
      { roleKey: 'r2', roleLabel: 'Bên B (Bên bán)', headingVi: 'ĐẠI DIỆN BÊN BÁN' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'danh_muc_hang_hoa',
        labelVi: 'Tên hàng hóa, số lượng và quy cách',
        labelEn: 'Goods description & quantity',
        required: true,
        example: 'Thiết bị văn phòng theo Phụ lục 01 (10 bộ, mới 100%)',
        sourceHint: 'manual',
      },
      {
        key: 'gia_tri_hop_dong',
        labelVi: 'Tổng giá trị đơn hàng (VND)',
        labelEn: 'Total purchase value (VND)',
        required: true,
        example: '86.400.000 VND (đã bao gồm thuế GTGT 8%)',
        sourceHint: 'manual',
      },
      {
        key: 'dia_diem_giao_hang',
        labelVi: 'Địa điểm và thời hạn giao hàng',
        labelEn: 'Delivery location & schedule',
        required: true,
        example: 'Kho Bên A tại TP. Hồ Chí Minh trong vòng 05 ngày làm việc',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày ký hợp đồng',
        labelEn: 'Contract date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Hàng hóa, số lượng và tiêu chuẩn chất lượng',
        body: 'Bên B đồng ý bán và Bên A đồng ý mua hàng hóa: {{danh_muc_hang_hoa}} kể từ ngày {{ngay_hieu_luc}}. Hàng hóa phải đảm bảo nguồn gốc hợp pháp, đúng quy cách kỹ thuật và đầy đủ chứng từ kèm theo.',
      },
      {
        heading: 'Điều 2. Giá trị hợp đồng, hóa đơn điện tử và thanh toán',
        body: 'Tổng giá trị hàng hóa là {{gia_tri_hop_dong}}. Bên B xuất hóa đơn GTGT điện tử hợp lệ khi giao hàng. Bên A thanh toán qua chuyển khoản ngân hàng trong vòng 07 ngày làm việc sau khi kiểm nhận hàng hóa đạt yêu cầu.',
      },
      {
        heading: 'Điều 3. Giao nhận, chuyển rủi ro và bảo hành',
        body: 'Địa điểm và tiến độ giao hàng: {{dia_diem_giao_hang}}. Rủi ro đối với hàng hóa chuyển sang Bên A kể từ thời điểm hai bên ký biên bản giao nhận. Bên B thực hiện bảo hành hoặc đổi trả hàng lỗi kỹ thuật theo chính sách bảo hành của nhà sản xuất.',
      },
      {
        heading: 'Điều 4. Phạt vi phạm và giải quyết tranh chấp',
        body: 'Mức phạt vi phạm nghĩa vụ hợp đồng thương mại không vượt quá 8% giá trị phần nghĩa vụ bị vi phạm theo Luật Thương mại 2005. Tranh chấp không thương lượng được sẽ giải quyết tại Tòa án có thẩm quyền tại Việt Nam.',
      },
    ],
  },
  {
    key: 'corporate_poa',
    title: 'Giấy ủy quyền doanh nghiệp',
    titleEn: 'Corporate Power of Attorney',
    headingVi: 'GIẤY ỦY QUYỀN DOANH NGHIỆP',
    headingEn: 'CORPORATE POWER OF ATTORNEY',
    category: 'corporate',
    description:
      'Ủy quyền nhân sự đại diện doanh nghiệp ký hồ sơ, giao dịch ngân hàng, thuế hoặc làm việc với đối tác trong phạm vi và thời hạn xác định.',
    descriptionEn:
      'Authorizes a designated representative to sign documents or handle business, tax, or partner matters within a clear scope and period.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Doanh nghiệp 2020 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'service_agreement',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên ủy quyền (Người đại diện pháp luật)', headingVi: 'BÊN ỦY QUYỀN' },
      { roleKey: 'r2', roleLabel: 'Bên được ủy quyền', headingVi: 'BÊN ĐƯỢC ỦY QUYỀN' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'pham_vi_uy_quyen',
        labelVi: 'Phạm vi công việc được ủy quyền',
        labelEn: 'Authorized scope',
        required: true,
        example: 'Ký biên bản bàn giao, hóa đơn và hồ sơ làm việc với cơ quan thuế',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_uy_quyen',
        labelVi: 'Thời hạn ủy quyền',
        labelEn: 'Authorization validity period',
        required: true,
        example: 'Từ ngày 2026-12-21 đến hết ngày 2027-06-30',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày lập giấy ủy quyền',
        labelEn: 'Issue date',
        required: true,
        example: '2026-12-21',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Phạm vi ủy quyền',
        body: 'Bằng Giấy ủy quyền lập ngày {{ngay_hieu_luc}}, Bên ủy quyền ({{ten_ben_a}}, đại diện: {{dai_dien_ben_a}}) ủy quyền cho Bên được ủy quyền ({{dai_dien_ben_b}} / {{ten_ben_b}}) thay mặt doanh nghiệp thực hiện công việc: {{pham_vi_uy_quyen}}.',
      },
      {
        heading: 'Điều 2. Thời hạn và giới hạn ủy quyền',
        body: 'Thời hạn ủy quyền: {{thoi_han_uy_quyen}} hoặc cho đến khi hoàn thành công việc được ủy quyền, tùy thời điểm nào đến trước. Bên được ủy quyền không được ủy quyền lại cho bên thứ ba nếu chưa có chấp thuận bằng văn bản của Bên ủy quyền.',
      },
      {
        heading: 'Điều 3. Trách nhiệm của các bên',
        body: 'Bên được ủy quyền chỉ hành động trong đúng phạm vi ủy quyền, báo cáo kịp thời kết quả thực hiện và chịu trách nhiệm đối với hành vi vượt quá phạm vi ủy quyền. Bên ủy quyền chịu trách nhiệm pháp lý đối với các giao dịch hợp lệ do Bên được ủy quyền thực hiện trong phạm vi nêu trên.',
      },
    ],
  },
  {
    key: 'internal_advance_request',
    title: 'Đề nghị tạm ứng / thanh toán nội bộ',
    titleEn: 'Internal Advance / Expense Approval',
    headingVi: 'ĐỀ NGHỊ TẠM ỨNG / THANH TOÁN NỘI BỘ',
    headingEn: 'INTERNAL ADVANCE & EXPENSE APPROVAL',
    category: 'internal_team',
    description:
      'Phiếu đề nghị tạm ứng công tác phí, mua sắm hoặc thanh toán chi phí nội bộ cho nhân viên SME kèm hạn hoàn ứng và duyệt chi.',
    descriptionEn:
      'Internal employee advance or expense reimbursement request with purpose, VND amount, settlement deadline, and manager approval.',
    legalBasis: 'Luật Kế toán 2015, Thông tư 133/2016/TT-BTC và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'internal_advance_request',
    roles: [
      { roleKey: 'r1', roleLabel: 'Người phê duyệt (Giám đốc / Kế toán trưởng)', headingVi: 'NGƯỜI PHÊ DUYỆT' },
      { roleKey: 'r2', roleLabel: 'Người đề nghị (Nhân viên)', headingVi: 'NGƯỜI ĐỀ NGHỊ' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'so_de_nghi',
        labelVi: 'Số phiếu đề nghị',
        labelEn: 'Request number',
        required: false,
        example: 'TU-2026-012',
        sourceHint: 'manual',
      },
      {
        key: 'noi_dung_chi',
        labelVi: 'Nội dung tạm ứng / chi phí thanh toán',
        labelEn: 'Advance or expense purpose',
        required: true,
        example: 'Tạm ứng công tác phí gặp khách hàng tại Đà Nẵng (03 ngày)',
        sourceHint: 'manual',
      },
      {
        key: 'so_tien_tam_ung',
        labelVi: 'Số tiền đề nghị (VND)',
        labelEn: 'Requested amount (VND)',
        required: true,
        example: '8.500.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_hoan_ung',
        labelVi: 'Thời hạn quyết toán / hoàn ứng',
        labelEn: 'Settlement / reconciliation deadline',
        required: true,
        example: 'Trong vòng 07 ngày làm việc sau khi kết thúc công tác',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày lập đề nghị',
        labelEn: 'Request date',
        required: true,
        example: '2026-12-24',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Nội dung và số tiền đề nghị tạm ứng / thanh toán',
        body: 'Theo Phiếu đề nghị số {{so_de_nghi}} lập ngày {{ngay_hieu_luc}}, nhân sự {{ten_ben_b}} (đại diện/bộ phận: {{dai_dien_ben_b}}) đề nghị {{ten_ben_a}} phê duyệt khoản tạm ứng / thanh toán nội bộ cho mục đích: {{noi_dung_chi}} với tổng số tiền là {{so_tien_tam_ung}}.',
      },
      {
        heading: 'Điều 2. Chứng từ kèm theo và thời hạn hoàn ứng',
        body: 'Người đề nghị cam kết sử dụng khoản tiền đúng mục đích đã được phê duyệt và nộp đầy đủ hóa đơn, chứng từ hợp lệ cho bộ phận kế toán trong thời hạn: {{thoi_han_hoan_ung}}. Trường hợp chi thực tế thấp hơn số tạm ứng, người đề nghị hoàn trả phần chênh lệch cho doanh nghiệp.',
      },
      {
        heading: 'Điều 3. Xác nhận phê duyệt và hiệu lực điện tử',
        body: 'Phiếu đề nghị có hiệu lực giải ngân sau khi người đề nghị và người có thẩm quyền phê duyệt ký xác nhận điện tử bên dưới theo Luật Giao dịch điện tử 2023 và quy chế tài chính nội bộ của doanh nghiệp.',
      },
    ],
  },
  {
    key: 'employee_asset_handover',
    title: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    titleEn: 'Employee Asset Handover Minute',
    headingVi: 'BIÊN BẢN BÀN GIAO TÀI SẢN VÀ THIẾT BỊ NHÂN VIÊN',
    headingEn: 'EMPLOYEE ASSET & EQUIPMENT HANDOVER MINUTE',
    category: 'internal_team',
    description:
      'Ghi nhận bàn giao máy tính, điện thoại, thẻ ra vào và thiết bị làm việc cho nhân viên: số serial, tình trạng, giá trị và trách nhiệm bảo quản.',
    descriptionEn:
      'Documents company laptop, phone, badge, or equipment issued to an employee with condition, value, and custody responsibilities.',
    legalBasis: 'Bộ luật Dân sự 2015, Bộ luật Lao động 2019 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'employee_asset_handover',
    roles: [
      { roleKey: 'r1', roleLabel: 'Bên giao (Đại diện Công ty / Hành chính IT)', headingVi: 'BÊN GIAO (CÔNG TY)' },
      { roleKey: 'r2', roleLabel: 'Bên nhận (Nhân viên)', headingVi: 'BÊN NHẬN (NHÂN VIÊN)' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'danh_muc_thiet_bi',
        labelVi: 'Danh mục tài sản, mã tài sản / số serial',
        labelEn: 'Asset list & serial numbers',
        required: true,
        example: '01 Laptop MacBook Air M3 (Serial: C02XYZ1234) kèm sạc chính hãng và 01 thẻ ra vào',
        sourceHint: 'manual',
      },
      {
        key: 'tinh_trang_thiet_bi',
        labelVi: 'Tình trạng tài sản khi bàn giao',
        labelEn: 'Condition at handover',
        required: true,
        example: 'Mới 98%, hoạt động bình thường, đầy đủ phụ kiện',
        sourceHint: 'manual',
      },
      {
        key: 'gia_tri_tai_san',
        labelVi: 'Giá trị tham chiếu tài sản (VND)',
        labelEn: 'Reference asset value (VND)',
        required: false,
        example: '28.000.000 VND',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày bàn giao',
        labelEn: 'Handover date',
        required: true,
        example: '2026-12-24',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Danh mục tài sản và tình trạng bàn giao',
        body: 'Vào ngày {{ngay_hieu_luc}}, đại diện {{ten_ben_a}} tiến hành bàn giao cho nhân viên {{ten_ben_b}} tài sản, thiết bị sau: {{danh_muc_thiet_bi}}. Tình trạng khi bàn giao: {{tinh_trang_thiet_bi}}. Giá trị tham chiếu: {{gia_tri_tai_san}}.',
      },
      {
        heading: 'Điều 2. Trách nhiệm sử dụng, bảo quản và bảo mật thiết bị',
        body: 'Bên nhận cam kết sử dụng tài sản đúng mục đích công việc, bảo quản cẩn thận, không tự ý cho mượn, cầm cố hoặc cài đặt phần mềm không có bản quyền. Khi phát sinh hư hỏng, mất mát, Bên nhận thông báo ngay cho bộ phận quản lý trong vòng 24 giờ để phối hợp xử lý.',
      },
      {
        heading: 'Điều 3. Hoàn trả tài sản khi điều chuyển hoặc nghỉ việc',
        body: 'Bên nhận có nghĩa vụ bàn giao lại đầy đủ tài sản và dữ liệu công việc theo yêu cầu của công ty khi thay đổi vị trí công tác hoặc chấm dứt hợp đồng lao động. Trường hợp hư hỏng nặng hoặc mất mát do lỗi chủ quan, việc bồi thường thực hiện theo quy định của Bộ luật Lao động 2019 và nội quy công ty.',
      },
    ],
  },
  {
    key: 'internal_employee_nda',
    title: 'Cam kết bảo mật thông tin nhân sự',
    titleEn: 'Internal Employee NDA',
    headingVi: 'CAM KẾT BẢO MẬT THÔNG TIN NHÂN SỰ',
    headingEn: 'INTERNAL EMPLOYEE NON-DISCLOSURE AGREEMENT',
    category: 'internal_team',
    description:
      'Cam kết bảo mật dữ liệu khách hàng, bảng giá, mã nguồn, tài liệu tài chính và bí mật kinh doanh dành cho nhân sự nội bộ.',
    descriptionEn:
      'Employee confidentiality commitment protecting customer lists, pricing, source code, financial data, and internal trade secrets.',
    legalBasis: 'Bộ luật Lao động 2019, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'internal_employee_nda',
    roles: [
      { roleKey: 'r1', roleLabel: 'Đại diện Công ty (Người sử dụng lao động)', headingVi: 'ĐẠI DIỆN CÔNG TY' },
      { roleKey: 'r2', roleLabel: 'Nhân sự cam kết', headingVi: 'NHÂN SỰ CAM KẾT' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'vi_tri_cong_tac',
        labelVi: 'Vị trí công tác / Bộ phận',
        labelEn: 'Role / Department',
        required: true,
        example: 'Chuyên viên kinh doanh - Phòng Kinh doanh',
        sourceHint: 'manual',
      },
      {
        key: 'pham_vi_thong_tin_mat',
        labelVi: 'Phạm vi thông tin bảo mật',
        labelEn: 'Confidential information scope',
        required: true,
        example: 'Danh sách khách hàng CRM, bảng giá nội bộ, hợp đồng, tài liệu kỹ thuật và số liệu tài chính',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_bao_mat',
        labelVi: 'Thời hạn bảo mật sau khi nghỉ việc',
        labelEn: 'Post-employment confidentiality period',
        required: true,
        example: '24 tháng kể từ ngày chấm dứt làm việc',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày hiệu lực cam kết',
        labelEn: 'Effective date',
        required: true,
        example: '2026-12-24',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Phạm vi thông tin bảo mật nội bộ',
        body: 'Kể từ ngày {{ngay_hieu_luc}}, nhân sự {{ten_ben_b}} (vị trí: {{vi_tri_cong_tac}}) cam kết bảo mật toàn bộ thông tin nội bộ của {{ten_ben_a}}, bao gồm nhưng không giới hạn ở: {{pham_vi_thong_tin_mat}}.',
      },
      {
        heading: 'Điều 2. Nghĩa vụ bảo vệ dữ liệu và giới hạn sao chép',
        body: 'Nhân sự chỉ truy cập và sử dụng thông tin mật cho đúng nhiệm vụ được giao, không tự ý sao chép, tải xuống thiết bị cá nhân, gửi ra ngoài doanh nghiệp hoặc tiết lộ cho bên thứ ba khi chưa có phê duyệt bằng văn bản của Ban Giám đốc.',
      },
      {
        heading: 'Điều 3. Hoàn trả dữ liệu, thời hạn hiệu lực và xử lý vi phạm',
        body: 'Khi chấm dứt công việc hoặc theo yêu cầu của công ty, nhân sự bàn giao và xóa toàn bộ bản sao tài liệu mật trên phương tiện cá nhân (nếu có). Nghĩa vụ bảo mật tiếp tục duy trì trong thời hạn {{thoi_han_bao_mat}}. Hành vi vi phạm có thể bị xử lý kỷ luật lao động và bồi thường thiệt hại theo quy định pháp luật Việt Nam.',
      },
    ],
  },
  {
    key: 'company_handbook_ack',
    title: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    titleEn: 'Company Handbook / Policy Acknowledgement',
    headingVi: 'XÁC NHẬN ĐÃ ĐỌC VÀ TUÂN THỦ NỘI QUY CÔNG TY',
    headingEn: 'COMPANY HANDBOOK & POLICY ACKNOWLEDGEMENT',
    category: 'internal_team',
    description:
      'Biên bản xác nhận nhân viên mới hoặc toàn công ty đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy lao động, chính sách làm việc và bảo mật.',
    descriptionEn:
      'Onboarding or annual policy acknowledgement confirming the employee received, read, and agrees to follow the company handbook.',
    legalBasis: 'Bộ luật Lao động 2019 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'company_handbook_ack',
    roles: [
      { roleKey: 'r1', roleLabel: 'Đại diện Công ty (Nhân sự / Ban Giám đốc)', headingVi: 'ĐẠI DIỆN CÔNG TY' },
      { roleKey: 'r2', roleLabel: 'Nhân viên xác nhận', headingVi: 'NHÂN VIÊN XÁC NHẬN' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'phien_ban_noi_quy',
        labelVi: 'Tên và phiên bản Nội quy / Chính sách',
        labelEn: 'Handbook / policy version',
        required: true,
        example: 'Nội quy lao động & Sổ tay nhân viên phiên bản 2026.1',
        sourceHint: 'manual',
      },
      {
        key: 'vi_tri_cong_tac',
        labelVi: 'Vị trí công tác / Bộ phận',
        labelEn: 'Role / Department',
        required: true,
        example: 'Kỹ sư phần mềm - Phòng Kỹ thuật',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày xác nhận',
        labelEn: 'Acknowledgement date',
        required: true,
        example: '2026-12-24',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Xác nhận tiếp nhận và đọc hiểu tài liệu nội quy',
        body: 'Vào ngày {{ngay_hieu_luc}}, nhân viên {{ten_ben_b}} (vị trí: {{vi_tri_cong_tac}}) xác nhận đã nhận đủ bản điện tử hoặc bản in và đã đọc hiểu toàn bộ nội dung của {{phien_ban_noi_quy}} do {{ten_ben_a}} ban hành.',
      },
      {
        heading: 'Điều 2. Cam kết tuân thủ quy định làm việc và văn hóa doanh nghiệp',
        body: 'Nhân viên cam kết tuân thủ thời giờ làm việc, quy trình phê duyệt nội bộ, quy định an toàn thông tin, sử dụng tài sản công ty và các chuẩn mực ứng xử nghề nghiệp nêu trong Nội quy. Khi có thắc mắc, nhân viên chủ động trao đổi với quản lý trực tiếp hoặc bộ phận Nhân sự.',
      },
      {
        heading: 'Điều 3. Cập nhật chính sách và lưu trữ hồ sơ điện tử',
        body: 'Doanh nghiệp có quyền cập nhật Nội quy phù hợp quy định pháp luật và thông báo cho toàn thể nhân sự trước khi áp dụng. Bản xác nhận ký điện tử này được lưu trong hồ sơ nhân sự theo Luật Giao dịch điện tử 2023.',
      },
    ],
  },
  {
    key: 'internal_signing_auth',
    title: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    titleEn: 'Time-Bounded Internal Signing Authorization',
    headingVi: 'GIẤY ỦY QUYỀN KÝ DUYỆT NỘI BỘ CÓ THỜI HẠN',
    headingEn: 'TIME-BOUNDED INTERNAL SIGNING AUTHORIZATION',
    category: 'internal_team',
    description:
      'Ủy quyền nội bộ có giới hạn thời gian và hạn mức để quản lý hoặc kế toán thay mặt Giám đốc ký duyệt đề nghị chi, biên bản bàn giao hoặc đơn hàng.',
    descriptionEn:
      'Time-bounded internal delegation allowing a manager or accountant to approve expenses, handovers, or orders up to a clear limit.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Doanh nghiệp 2020 và Luật Giao dịch điện tử 2023',
    disclaimerVi: GENERAL_SME_DISCLAIMER_VI,
    disclaimerEn: GENERAL_SME_DISCLAIMER_EN,
    drafterKind: 'internal_signing_auth',
    roles: [
      { roleKey: 'r1', roleLabel: 'Người ủy quyền (Đại diện pháp luật / Giám đốc)', headingVi: 'NGƯỜI ỦY QUYỀN' },
      { roleKey: 'r2', roleLabel: 'Nhân sự được ủy quyền', headingVi: 'NHÂN SỰ ĐƯỢC ỦY QUYỀN' },
    ],
    variables: [
      ...COMMON_PARTY_VARS,
      {
        key: 'pham_vi_ky_duyet',
        labelVi: 'Phạm vi chứng từ / hồ sơ được ký duyệt',
        labelEn: 'Authorized signing scope',
        required: true,
        example: 'Ký duyệt phiếu đề nghị tạm ứng, biên bản bàn giao và đơn đặt hàng nội bộ',
        sourceHint: 'manual',
      },
      {
        key: 'han_muc_duyet',
        labelVi: 'Hạn mức phê duyệt tối đa (VND)',
        labelEn: 'Maximum approval limit (VND)',
        required: true,
        example: '50.000.000 VND / giao dịch',
        sourceHint: 'manual',
      },
      {
        key: 'thoi_han_uy_quyen',
        labelVi: 'Thời hạn hiệu lực ủy quyền',
        labelEn: 'Authorization validity period',
        required: true,
        example: 'Từ ngày 2026-12-24 đến hết ngày 2027-06-30',
        sourceHint: 'manual',
      },
      {
        key: 'ngay_hieu_luc',
        labelVi: 'Ngày lập giấy ủy quyền',
        labelEn: 'Issue date',
        required: true,
        example: '2026-12-24',
        sourceHint: 'today',
      },
    ],
    clauses: [
      {
        heading: 'Điều 1. Phạm vi và hạn mức ký duyệt nội bộ',
        body: 'Lập ngày {{ngay_hieu_luc}}, Người ủy quyền ({{dai_dien_ben_a}}, đại diện {{ten_ben_a}}) ủy quyền cho nhân sự {{ten_ben_b}} ({{dai_dien_ben_b}}) thay mặt ký duyệt trong phạm vi: {{pham_vi_ky_duyet}}, với hạn mức tối đa: {{han_muc_duyet}}.',
      },
      {
        heading: 'Điều 2. Thời hạn hiệu lực và nguyên tắc không ủy quyền lại',
        body: 'Giấy ủy quyền có hiệu lực trong thời gian: {{thoi_han_uy_quyen}} và tự động hết hiệu lực khi hết thời hạn hoặc khi Người ủy quyền ban hành văn bản thu hồi. Người được ủy quyền không được ủy quyền lại cho cá nhân khác.',
      },
      {
        heading: 'Điều 3. Nghĩa vụ báo cáo và trách nhiệm pháp lý',
        body: 'Người được ủy quyền chịu trách nhiệm kiểm tra tính hợp lệ của hồ sơ trước khi ký, báo cáo định kỳ các chứng từ đã duyệt và chịu trách nhiệm cá nhân đối với hành vi ký duyệt vượt quá phạm vi hoặc hạn mức nêu tại Điều 1.',
      },
    ],
  },
];

const TEMPLATE_BY_KEY = new Map<SignVnSmeStarterKey, VnSmeStarterDefinition>(
  VN_SME_STARTER_TEMPLATES.map((tpl) => [tpl.key, tpl]),
);

export function getVnSmeStarterTemplate(key: SignVnSmeStarterKey): VnSmeStarterDefinition {
  const found = TEMPLATE_BY_KEY.get(key);
  if (!found) {
    throw new Error(`Unknown Vietnam SME starter template key: ${key}`);
  }
  return found;
}

export function listVnSmeStarterTemplates(category?: SignVnSmeStarterCategory): SignVnSmeStarterItem[] {
  const filtered = category
    ? VN_SME_STARTER_TEMPLATES.filter((t) => t.category === category)
    : VN_SME_STARTER_TEMPLATES;
  return filtered.map((t) => ({
    key: t.key,
    title: t.title,
    titleEn: t.titleEn,
    category: t.category,
    description: t.description,
    descriptionEn: t.descriptionEn,
    legalBasis: t.legalBasis,
    disclaimerVi: t.disclaimerVi,
    disclaimerEn: t.disclaimerEn,
    drafterKind: t.drafterKind,
    variableCount: t.variables.length,
    fieldCount: 6,
    roleCount: t.roles.length,
    variables: [...t.variables],
  }));
}

/** Neutralizes {{ and }} sequences and control/em-dash chars in user-provided values before PDF rendering. */
export function neutralizeStarterText(raw: string): string {
  let out = raw
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  while (out.includes('{{')) out = out.replace(/\{\{/g, '{ {');
  while (out.includes('}}')) out = out.replace(/\}\}/g, '} }');
  return out;
}

const PLACEHOLDER_RE = /\{\{([a-z0-9_]+)\}\}/g;

export function inspectVnSmeStarterBlanks(
  key: SignVnSmeStarterKey,
  variableValues: Readonly<Record<string, string>> = {},
): VnSmeStarterBlankCheck {
  const tpl = getVnSmeStarterTemplate(key);
  const blankVariables: string[] = [];
  let filledCount = 0;

  for (const v of tpl.variables) {
    const val = (variableValues[v.key] ?? '').trim();
    if (val.length > 0) {
      filledCount += 1;
    } else if (v.required) {
      blankVariables.push(v.key);
    }
  }

  const blankClauses: string[] = [];
  for (const clause of tpl.clauses) {
    const matches = clause.body.matchAll(PLACEHOLDER_RE);
    let hasBlank = false;
    for (const m of matches) {
      const varKey = m[1]!;
      const val = (variableValues[varKey] ?? '').trim();
      if (val.length === 0) {
        hasBlank = true;
        break;
      }
    }
    if (hasBlank) {
      blankClauses.push(clause.heading);
    }
  }

  return {
    blankVariables,
    blankClauses,
    filledCount,
    totalCount: tpl.variables.length,
  };
}

function resolveClauseText(templateText: string, variableValues: Readonly<Record<string, string>>): string {
  return templateText.replace(PLACEHOLDER_RE, (_full, varKey: string) => {
    const raw = (variableValues[varKey] ?? '').trim();
    if (raw.length > 0) {
      return neutralizeStarterText(raw);
    }
    return `[${varKey}]`;
  });
}

const MARGIN = 48;
const CONTENT_WIDTH = SIGN_PDF_A4_WIDTH - MARGIN * 2;
const TOP_Y = SIGN_PDF_A4_HEIGHT - MARGIN;
const BOTTOM_Y = MARGIN + 26;
const BODY_SIZE = 9.4;
const INK: SignPdfRgb = [0.1, 0.12, 0.16];
const MUTED: SignPdfRgb = [0.38, 0.42, 0.48];
const RULE: SignPdfRgb = [0.76, 0.8, 0.85];
const BOX_BG: SignPdfRgb = [0.97, 0.98, 0.99];
const SIGN_TAG_INK: SignPdfRgb = [0.7, 0.75, 0.82];

function wrapText(
  fonts: SignPdfFontSet,
  text: string,
  weight: SignPdfFontWeight,
  size: number,
  maxWidth: number,
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = '';

  const pushOversizedWord = (word: string) => {
    let chunk = '';
    for (const ch of word) {
      const candidate = chunk + ch;
      if (chunk && fonts.measure(candidate, weight, size) > maxWidth) {
        lines.push(chunk);
        chunk = ch;
      } else {
        chunk = candidate;
      }
    }
    if (chunk) current = chunk;
  };

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (fonts.measure(candidate, weight, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) {
      lines.push(current);
      current = '';
    }
    if (fonts.measure(word, weight, size) <= maxWidth) {
      current = word;
    } else {
      pushOversizedWord(word);
    }
  }
  if (current) lines.push(current);
  return lines;
}

class StarterTemplatePdfCursor {
  readonly doc: SignPdfDocument;
  readonly fonts: SignPdfFontSet;
  page: SignPdfPage;
  y: number;

  constructor(fonts: SignPdfFontSet, title: string, author: string) {
    this.fonts = fonts;
    this.doc = new SignPdfDocument(fonts, {
      title,
      author,
      subject: 'Ludy eSign Vietnam SME Starter Template',
    });
    this.page = this.doc.addPage();
    this.y = TOP_Y;
  }

  ensureSpace(height: number): void {
    if (this.y - height < BOTTOM_Y) {
      this.page = this.doc.addPage();
      this.y = TOP_Y;
    }
  }

  writeParagraph(
    text: string,
    opts: {
      weight?: SignPdfFontWeight;
      size?: number;
      color?: SignPdfRgb;
      align?: 'left' | 'center';
      gapAfter?: number;
    } = {},
  ): void {
    const weight = opts.weight ?? 'regular';
    const size = opts.size ?? BODY_SIZE;
    const color = opts.color ?? INK;
    const lineHeight = size * 1.42;
    const lines = wrapText(this.fonts, text, weight, size, CONTENT_WIDTH);
    for (const line of lines) {
      this.ensureSpace(lineHeight);
      this.y -= lineHeight;
      const x =
        opts.align === 'center'
          ? MARGIN + Math.max(0, (CONTENT_WIDTH - this.fonts.measure(line, weight, size)) / 2)
          : MARGIN;
      this.page.text(x, this.y, line, { weight, size, color });
    }
    if (opts.gapAfter) {
      this.y -= opts.gapAfter;
    }
  }
}

function roundNorm(value: number): number {
  return Math.round(Math.max(0, Math.min(1, value)) * 1_000_000) / 1_000_000;
}

function buildStarterPreplacedFields(params: {
  pageNumber: number;
  leftX: number;
  rightX: number;
  colWidth: number;
  boxTop: number;
  boxBottom: number;
  role1Label: string;
  role2Label: string;
}): VnSmeStarterPreplacedField[] {
  const { pageNumber, leftX, rightX, colWidth, boxTop, boxBottom, role1Label, role2Label } = params;
  const padX = 12;
  const innerW = colWidth - padX * 2;
  const wNorm = roundNorm(innerW / SIGN_PDF_A4_WIDTH);

  // Convert PDF bottom-left coordinates into normalized top-left 0..1 box coordinates.
  const sigTopFromTop = SIGN_PDF_A4_HEIGHT - (boxTop - 6);
  const sigH = 38;
  const dateTopFromTop = SIGN_PDF_A4_HEIGHT - (boxBottom + 28);
  const dateH = 22;
  const textTopFromTop = SIGN_PDF_A4_HEIGHT - (boxBottom - 4);
  const textH = 20;

  const makeCol = (roleKey: 'r1' | 'r2', colX: number, labelPrefix: string): VnSmeStarterPreplacedField[] => {
    const xNorm = roundNorm((colX + padX) / SIGN_PDF_A4_WIDTH);
    return [
      {
        roleKey,
        fieldType: 'signature',
        pageNumber,
        xNorm,
        yNorm: roundNorm(sigTopFromTop / SIGN_PDF_A4_HEIGHT),
        wNorm,
        hNorm: roundNorm(sigH / SIGN_PDF_A4_HEIGHT),
        label: `Chữ ký ${labelPrefix}`,
        required: true,
      },
      {
        roleKey,
        fieldType: 'date',
        pageNumber,
        xNorm,
        yNorm: roundNorm(dateTopFromTop / SIGN_PDF_A4_HEIGHT),
        wNorm,
        hNorm: roundNorm(dateH / SIGN_PDF_A4_HEIGHT),
        label: `Ngày ký ${labelPrefix}`,
        required: true,
        fontSizePt: 10,
      },
      {
        roleKey,
        fieldType: 'text',
        pageNumber,
        xNorm,
        yNorm: roundNorm(textTopFromTop / SIGN_PDF_A4_HEIGHT),
        wNorm,
        hNorm: roundNorm(textH / SIGN_PDF_A4_HEIGHT),
        label: `Họ tên / chức vụ ${labelPrefix}`,
        required: true,
        fontSizePt: 10,
      },
    ];
  };

  return [...makeCol('r1', leftX, role1Label), ...makeCol('r2', rightX, role2Label)];
}

export interface VnSmeStarterLayoutResult {
  readonly key: SignVnSmeStarterKey;
  readonly title: string;
  readonly filename: string;
  readonly pageCount: number;
  readonly pageDimensions: Array<{ page: number; widthPt: number; heightPt: number }>;
  readonly preplacedFields: VnSmeStarterPreplacedField[];
  readonly blankVariables: string[];
  readonly blankClauses: string[];
}

function buildStarterDocumentLayout(
  key: SignVnSmeStarterKey,
  variableValues: Readonly<Record<string, string>> = {},
  options: { title?: string | undefined; fonts?: SignPdfFontSet | undefined } = {},
): VnSmeStarterLayoutResult & { readonly doc: SignPdfDocument } {
  const tpl = getVnSmeStarterTemplate(key);
  const fonts = options.fonts ?? signContractFonts();
  const cleanTitle = options.title ? neutralizeStarterText(options.title).slice(0, 300) : tpl.title;
  const effectiveTitle = cleanTitle || tpl.title;
  const blanks = inspectVnSmeStarterBlanks(key, variableValues);

  const valOrBlank = (varKey: string): string => {
    const raw = (variableValues[varKey] ?? '').trim();
    return raw.length > 0 ? neutralizeStarterText(raw) : `[${varKey}]`;
  };

  const partyAName = valOrBlank('ten_ben_a');
  const partyATax = valOrBlank('mst_ben_a');
  const partyAAddr = valOrBlank('dia_chi_ben_a');
  const partyARep = valOrBlank('dai_dien_ben_a');

  const partyBName = valOrBlank('ten_ben_b');
  const partyBTax = valOrBlank('mst_ben_b');
  const partyBAddr = valOrBlank('dia_chi_ben_b');
  const partyBRep = valOrBlank('dai_dien_ben_b');

  const cursor = new StarterTemplatePdfCursor(fonts, effectiveTitle, partyAName);

  cursor.writeParagraph('CỘNG HÒA XÃ HỘI CHỦ NGHĨA VIỆT NAM', { weight: 'bold', size: 10.5, align: 'center' });
  cursor.writeParagraph('Độc lập - Tự do - Hạnh phúc', { weight: 'bold', size: 9.5, align: 'center', gapAfter: 4 });
  cursor.page.line(MARGIN + 170, cursor.y + 2, MARGIN + CONTENT_WIDTH - 170, cursor.y + 2, { color: RULE, width: 0.6 });
  cursor.y -= 10;

  cursor.writeParagraph(tpl.headingVi, { weight: 'bold', size: 13.5, align: 'center' });
  cursor.writeParagraph(tpl.headingEn, { weight: 'regular', size: 8.8, color: MUTED, align: 'center', gapAfter: 3 });
  cursor.writeParagraph(`Căn cứ: ${tpl.legalBasis}`, {
    weight: 'regular',
    size: 8.4,
    color: MUTED,
    align: 'center',
    gapAfter: 10,
  });

  cursor.writeParagraph('I. THÔNG TIN CÁC BÊN THAM GIA', { weight: 'bold', size: 10, gapAfter: 3 });
  cursor.writeParagraph(`${tpl.roles[0].roleLabel}: ${partyAName}`, { weight: 'bold', size: 9.2 });
  cursor.writeParagraph(`Mã số thuế: ${partyATax} | Địa chỉ: ${partyAAddr}`, { size: 9 });
  cursor.writeParagraph(`Người đại diện: ${partyARep}`, { size: 9, gapAfter: 5 });

  cursor.writeParagraph(`${tpl.roles[1].roleLabel}: ${partyBName}`, { weight: 'bold', size: 9.2 });
  cursor.writeParagraph(`Mã số thuế / CCCD: ${partyBTax} | Địa chỉ: ${partyBAddr}`, { size: 9 });
  cursor.writeParagraph(`Người đại diện: ${partyBRep}`, { size: 9, gapAfter: 8 });

  cursor.writeParagraph('II. NỘI DUNG VÀ CÁC ĐIỀU KHOẢN THỎA THUẬN', { weight: 'bold', size: 10, gapAfter: 4 });
  for (const clause of tpl.clauses) {
    cursor.ensureSpace(34);
    cursor.writeParagraph(clause.heading, { weight: 'bold', size: 9.8, gapAfter: 2 });
    cursor.writeParagraph(resolveClauseText(clause.body, variableValues), {
      weight: 'regular',
      size: BODY_SIZE,
      gapAfter: 6,
    });
  }

  cursor.ensureSpace(36);
  cursor.writeParagraph(tpl.disclaimerVi, { weight: 'regular', size: 8.2, color: MUTED, gapAfter: 10 });

  const colGap = 24;
  const colWidth = (CONTENT_WIDTH - colGap) / 2;
  const leftX = MARGIN;
  const rightX = MARGIN + colWidth + colGap;

  const boxHeight = 76;
  const totalSigBlockHeight = 14 + 13 + 12 + 8 + boxHeight + 36;
  cursor.ensureSpace(totalSigBlockHeight);
  cursor.y -= 6;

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
  drawCenteredColLine(leftX, headY, tpl.roles[0].headingVi, 'bold', 9.5);
  drawCenteredColLine(rightX, headY, tpl.roles[1].headingVi, 'bold', 9.5);

  const subY = headY - 12;
  drawCenteredColLine(leftX, subY, '(Ký, ghi rõ họ tên và đóng dấu nếu có)', 'regular', 8, MUTED);
  drawCenteredColLine(rightX, subY, '(Ký, ghi rõ họ tên và đóng dấu nếu có)', 'regular', 8, MUTED);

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

  // Genuine field tags placed strictly here after all user/variable inputs were neutralized.
  cursor.page.text(leftX + 16, boxBottom + 42, '{{signature, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(leftX + 16, boxBottom + 14, '{{date, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(leftX + 16, boxBottom - 16, '{{text, r1}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 42, '{{signature, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom + 14, '{{date, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });
  cursor.page.text(rightX + 16, boxBottom - 16, '{{text, r2}}', { weight: 'regular', size: 8, color: SIGN_TAG_INK });

  const totalPages = cursor.doc.pages.length;
  const footerLeft = `${effectiveTitle} - Ludy eSign`;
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

  const pageDimensions = Array.from({ length: totalPages }, (_, idx) => ({
    page: idx + 1,
    widthPt: SIGN_PDF_A4_WIDTH,
    heightPt: SIGN_PDF_A4_HEIGHT,
  }));

  const preplacedFields = buildStarterPreplacedFields({
    pageNumber: totalPages,
    leftX,
    rightX,
    colWidth,
    boxTop,
    boxBottom,
    role1Label: tpl.roles[0].roleLabel,
    role2Label: tpl.roles[1].roleLabel,
  });

  return {
    key: tpl.key,
    title: effectiveTitle,
    filename: `ludy-starter-${tpl.key}.pdf`,
    pageCount: totalPages,
    pageDimensions,
    preplacedFields,
    blankVariables: blanks.blankVariables,
    blankClauses: blanks.blankClauses,
    doc: cursor.doc,
  };
}

/** Computes page count, preplaced field coordinates, and blank checks without PDF byte compression/hashing. */
export function computeVnSmeStarterLayout(
  key: SignVnSmeStarterKey,
  variableValues: Readonly<Record<string, string>> = {},
  options: { title?: string | undefined; fonts?: SignPdfFontSet | undefined } = {},
): VnSmeStarterLayoutResult {
  const { doc: _doc, ...layout } = buildStarterDocumentLayout(key, variableValues, options);
  return layout;
}

export function renderVnSmeStarterPdf(
  key: SignVnSmeStarterKey,
  variableValues: Readonly<Record<string, string>> = {},
  options: { title?: string | undefined; fonts?: SignPdfFontSet | undefined } = {},
): RenderedVnSmeStarterPdf {
  const { doc, ...layout } = buildStarterDocumentLayout(key, variableValues, options);
  const bytes = doc.toBytes();
  const sha256 = createHash('sha256').update(bytes).digest('hex');

  return {
    ...layout,
    bytes,
    sha256,
  };
}
