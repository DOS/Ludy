// SPDX-License-Identifier: AGPL-3.0-only
// Offline Vietnam SME Starter Templates Library Dialog (Wave 37A-1, Slice 103, #11263):
// 10 curated offline Vietnamese SME starter templates with category filter, 1-click "Dùng mẫu này"
// (synchronous double-submit lock + 375px mobile responsive layout), offline blank-variable checking,
// and optional metered Vy variable pre-fill (reusing existing signApi.prefillFromBrief, 100% AI-off parity).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignTemplateInstallStarterCommandResult,
  SignVnSmeStarterCategory,
  SignVnSmeStarterItem,
  SignVnSmeStarterKey,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

type CategoryFilter = 'all' | SignVnSmeStarterCategory;

const CATEGORY_ORDER: readonly CategoryFilter[] = [
  'all',
  'commercial',
  'confidentiality',
  'sales',
  'handover',
  'lease',
  'freelance',
  'amendment',
  'corporate',
  'internal_team',
];

const FALLBACK_VN_SME_STARTERS: readonly SignVnSmeStarterItem[] = [
  {
    key: 'service_agreement',
    title: 'Hợp đồng cung cấp dịch vụ',
    titleEn: 'Service Agreement',
    category: 'commercial',
    description:
      'Mẫu hợp đồng cung cấp dịch vụ B2B chuẩn Bộ luật Dân sự 2015: phạm vi công việc, tiến độ, phí dịch vụ, nghiệm thu và bảo mật.',
    descriptionEn:
      'Standard B2B service agreement under Vietnam Civil Code 2015 covering scope, milestones, service fees, acceptance, and confidentiality.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'service_agreement',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'ten_ben_a', labelVi: 'Tên Bên A (Doanh nghiệp của bạn)', labelEn: 'Party A name', required: true, example: 'Công ty TNHH Minh Phát', sourceHint: 'org_name' },
      { key: 'dai_dien_ben_a', labelVi: 'Người đại diện Bên A', labelEn: 'Party A representative', required: true, example: 'Nguyễn Văn An', sourceHint: 'org_representative' },
      { key: 'ten_ben_b', labelVi: 'Tên Bên B (Đối tác)', labelEn: 'Party B name', required: true, example: 'Công ty Cổ phần Phương Nam', sourceHint: 'crm_company' },
      { key: 'dai_dien_ben_b', labelVi: 'Người đại diện Bên B', labelEn: 'Party B representative', required: true, example: 'Trần Thị Bình', sourceHint: 'crm_contact' },
      { key: 'pham_vi_dich_vu', labelVi: 'Phạm vi và nội dung dịch vụ', labelEn: 'Scope of services', required: true, example: 'Thiết kế và vận hành website doanh nghiệp trong 06 tháng', sourceHint: 'manual' },
      { key: 'gia_tri_hop_dong', labelVi: 'Giá trị hợp đồng (VND)', labelEn: 'Contract value (VND)', required: true, example: '45.000.000 VND', sourceHint: 'manual' },
      { key: 'ngay_hieu_luc', labelVi: 'Ngày hiệu lực', labelEn: 'Effective date', required: true, example: '2026-12-21', sourceHint: 'today' },
    ],
  },
  {
    key: 'nda_mutual',
    title: 'Thỏa thuận bảo mật thông tin (NDA)',
    titleEn: 'Mutual Non-Disclosure Agreement (NDA)',
    category: 'confidentiality',
    description:
      'Thỏa thuận bảo mật hai chiều cho báo giá, dữ liệu khách hàng, tài liệu kỹ thuật và thảo luận hợp tác giữa hai doanh nghiệp.',
    descriptionEn:
      'Mutual NDA protecting pricing, customer data, technical documentation, and business partnership discussions.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Sở hữu trí tuệ và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'nda_mutual',
    variableCount: 11,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'ten_ben_a', labelVi: 'Tên Bên A', labelEn: 'Party A name', required: true, example: 'Công ty TNHH Minh Phát', sourceHint: 'org_name' },
      { key: 'ten_ben_b', labelVi: 'Tên Bên B', labelEn: 'Party B name', required: true, example: 'Công ty Cổ phần Phương Nam', sourceHint: 'crm_company' },
      { key: 'muc_dich_trao_doi', labelVi: 'Mục đích trao đổi thông tin', labelEn: 'Purpose of disclosure', required: true, example: 'Đánh giá hợp tác triển khai dự án phần mềm', sourceHint: 'manual' },
      { key: 'thoi_han_bao_mat', labelVi: 'Thời hạn bảo mật', labelEn: 'Confidentiality period', required: true, example: '24 tháng', sourceHint: 'manual' },
    ],
  },
  {
    key: 'quote_order',
    title: 'Báo giá kèm điều khoản chốt đơn',
    titleEn: 'Quote with Order Confirmation Terms',
    category: 'sales',
    description:
      'Báo giá thương mại có giá trị xác nhận đơn đặt hàng khi khách hàng ký điện tử: hạng mục, đơn giá, tiến độ giao và tạm ứng.',
    descriptionEn:
      'Commercial quotation serving as a binding order confirmation once e-signed.',
    legalBasis: 'Luật Thương mại 2005, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'service_agreement',
    variableCount: 13,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'ten_ben_a', labelVi: 'Tên Bên báo giá', labelEn: 'Supplier name', required: true, example: 'Công ty TNHH Minh Phát', sourceHint: 'org_name' },
      { key: 'ten_ben_b', labelVi: 'Tên Khách hàng', labelEn: 'Client name', required: true, example: 'Công ty Cổ phần Phương Nam', sourceHint: 'crm_company' },
      { key: 'hang_muc_bao_gia', labelVi: 'Danh mục sản phẩm / dịch vụ', labelEn: 'Quoted items', required: true, example: 'Gói triển khai hệ thống', sourceHint: 'manual' },
      { key: 'tong_gia_tri', labelVi: 'Tổng giá trị báo giá (VND)', labelEn: 'Total value (VND)', required: true, example: '28.500.000 VND', sourceHint: 'manual' },
    ],
  },
  {
    key: 'acceptance_handover',
    title: 'Biên bản nghiệm thu và bàn giao',
    titleEn: 'Acceptance and Handover Minutes',
    category: 'handover',
    description:
      'Xác nhận hoàn thành khối lượng công việc, sản phẩm bàn giao và làm căn cứ xuất hóa đơn GTGT, thanh toán đúng hạn.',
    descriptionEn:
      'Confirms completed deliverables and handover quality as the basis for VAT invoicing.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'acceptance_minutes',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'so_hop_dong_goc', labelVi: 'Số hợp đồng gốc', labelEn: 'Reference contract number', required: true, example: '01/2026/HĐDV', sourceHint: 'manual' },
      { key: 'hang_muc_ban_giao', labelVi: 'Hạng mục bàn giao', labelEn: 'Delivered items', required: true, example: 'Hoàn tất giai đoạn 1', sourceHint: 'manual' },
      { key: 'gia_tri_nghiem_thu', labelVi: 'Giá trị nghiệm thu (VND)', labelEn: 'Accepted value (VND)', required: true, example: '22.500.000 VND', sourceHint: 'manual' },
    ],
  },
  {
    key: 'office_lease',
    title: 'Hợp đồng thuê văn phòng / mặt bằng',
    titleEn: 'Office / Premises Lease Agreement',
    category: 'lease',
    description:
      'Mẫu hợp đồng thuê văn phòng hoặc mặt bằng kinh doanh cho SME: diện tích, tiền thuê, đặt cọc, điện nước và thông báo chấm dứt.',
    descriptionEn:
      'SME office or commercial premises lease covering area, rent, deposit, utilities, and termination notice.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Kinh doanh bất động sản và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'office_house_lease',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'dia_chi_mat_bang', labelVi: 'Địa chỉ mặt bằng thuê', labelEn: 'Premises address', required: true, example: 'Tầng 4, số 25 Lê Lợi, Q.1, TP. HCM', sourceHint: 'manual' },
      { key: 'tien_thue_thang', labelVi: 'Tiền thuê hàng tháng (VND)', labelEn: 'Monthly rent (VND)', required: true, example: '25.000.000 VND/tháng', sourceHint: 'manual' },
      { key: 'tien_dat_coc', labelVi: 'Số tiền đặt cọc (VND)', labelEn: 'Security deposit (VND)', required: true, example: '50.000.000 VND', sourceHint: 'manual' },
    ],
  },
  {
    key: 'freelancer_contract',
    title: 'Hợp đồng cộng tác viên / freelancer',
    titleEn: 'Freelancer / Independent Contractor Agreement',
    category: 'freelance',
    description:
      'Hợp đồng giao khoán dịch vụ cho cộng tác viên độc lập: đầu việc bàn giao, thù lao, khấu trừ thuế TNCN 10% và quyền sở hữu sản phẩm.',
    descriptionEn:
      'Independent contractor agreement with deliverables, fee, 10% PIT withholding note, and IP assignment.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thuế thu nhập cá nhân và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý pháp lý: Mẫu này là hợp đồng dịch vụ dân sự, KHÔNG phải Hợp đồng lao động (hr_contract) theo Bộ luật Lao động 2019.',
    disclaimerEn:
      'Statutory notice: Civil contractor agreement, NOT a statutory labor contract (hr_contract) under Labor Code 2019.',
    drafterKind: 'freelancer_contract',
    variableCount: 11,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'dau_viec_ban_giao', labelVi: 'Đầu việc bàn giao', labelEn: 'Deliverables', required: true, example: 'Thiết kế bộ nhận diện thương hiệu', sourceHint: 'manual' },
      { key: 'thu_lao_khoan', labelVi: 'Thù lao khoán (VND)', labelEn: 'Contractor fee (VND)', required: true, example: '15.000.000 VND', sourceHint: 'manual' },
    ],
  },
  {
    key: 'renewal_addendum',
    title: 'Phụ lục gia hạn hợp đồng',
    titleEn: 'Contract Renewal Addendum',
    category: 'amendment',
    description:
      'Phụ lục kéo dài thời hạn thực hiện hợp đồng gốc, cập nhật ngày hết hạn mới và mức giá điều chỉnh (nếu có).',
    descriptionEn:
      'Extends an existing contract with updated expiry date and optional fee adjustment.',
    legalBasis: 'Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'service_agreement',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'so_hop_dong_goc', labelVi: 'Số hợp đồng gốc', labelEn: 'Parent contract number', required: true, example: '01/2025/HĐDV', sourceHint: 'manual' },
      { key: 'ngay_het_han_moi', labelVi: 'Ngày hết hạn mới', labelEn: 'New expiry date', required: true, example: '2027-12-31', sourceHint: 'manual' },
    ],
  },
  {
    key: 'liquidation_minutes',
    title: 'Biên bản thanh lý hợp đồng',
    titleEn: 'Contract Liquidation Minutes',
    category: 'handover',
    description:
      'Chốt hoàn thành nghĩa vụ, đối chiếu số tiền đã thanh toán và công nợ còn lại, chấm dứt hợp đồng rõ ràng.',
    descriptionEn:
      'Confirms obligation completion, reconciles final balance, and cleanly closes the contract.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Thương mại 2005 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'liquidation_minutes',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'so_hop_dong_goc', labelVi: 'Số hợp đồng gốc', labelEn: 'Contract number', required: true, example: '01/2026/HĐDV', sourceHint: 'manual' },
      { key: 'tong_gia_tri_quyet_toan', labelVi: 'Tổng giá trị quyết toán (VND)', labelEn: 'Total settled value (VND)', required: true, example: '45.000.000 VND', sourceHint: 'manual' },
      { key: 'so_tien_con_lai', labelVi: 'Số tiền còn lại (VND)', labelEn: 'Remaining balance (VND)', required: true, example: '0 VND', sourceHint: 'manual' },
    ],
  },
  {
    key: 'goods_purchase',
    title: 'Hợp đồng mua bán hàng hóa',
    titleEn: 'Goods Sale & Purchase Agreement',
    category: 'commercial',
    description:
      'Hợp đồng mua bán hàng hóa theo Luật Thương mại 2005: quy cách hàng hóa, địa điểm giao nhận, thuế GTGT, hóa đơn điện tử và bảo hành.',
    descriptionEn:
      'Goods sale & purchase contract under Commercial Law 2005 covering specifications, delivery, VAT, and warranty.',
    legalBasis: 'Luật Thương mại 2005, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'goods_purchase',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'danh_muc_hang_hoa', labelVi: 'Tên hàng hóa, số lượng và quy cách', labelEn: 'Goods description', required: true, example: 'Thiết bị văn phòng (10 bộ)', sourceHint: 'manual' },
      { key: 'gia_tri_hop_dong', labelVi: 'Tổng giá trị đơn hàng (VND)', labelEn: 'Total purchase value (VND)', required: true, example: '86.400.000 VND', sourceHint: 'manual' },
      { key: 'dia_diem_giao_hang', labelVi: 'Địa điểm giao hàng', labelEn: 'Delivery location', required: true, example: 'Kho Bên A tại TP. HCM', sourceHint: 'manual' },
    ],
  },
  {
    key: 'corporate_poa',
    title: 'Giấy ủy quyền doanh nghiệp',
    titleEn: 'Corporate Power of Attorney',
    category: 'corporate',
    description:
      'Ủy quyền nhân sự đại diện doanh nghiệp ký hồ sơ, giao dịch ngân hàng, thuế hoặc làm việc với đối tác trong phạm vi và thời hạn xác định.',
    descriptionEn:
      'Authorizes a designated representative to handle business, tax, or partner matters within a clear scope and period.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Doanh nghiệp 2020 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'service_agreement',
    variableCount: 11,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'pham_vi_uy_quyen', labelVi: 'Phạm vi công việc được ủy quyền', labelEn: 'Authorized scope', required: true, example: 'Ký biên bản bàn giao và hồ sơ thuế', sourceHint: 'manual' },
      { key: 'thoi_han_uy_quyen', labelVi: 'Thời hạn ủy quyền', labelEn: 'Validity period', required: true, example: 'Đến hết ngày 2027-06-30', sourceHint: 'manual' },
    ],
  },
  {
    key: 'internal_advance_request',
    title: 'Đề nghị tạm ứng / thanh toán nội bộ',
    titleEn: 'Internal Advance / Expense Approval',
    category: 'internal_team',
    description:
      'Phiếu đề nghị tạm ứng công tác phí, mua sắm hoặc thanh toán chi phí nội bộ cho nhân viên SME kèm hạn hoàn ứng và duyệt chi.',
    descriptionEn:
      'Internal employee advance or expense reimbursement request with purpose, VND amount, settlement deadline, and manager approval.',
    legalBasis: 'Luật Kế toán 2015, Thông tư 133/2016/TT-BTC và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'internal_advance_request',
    variableCount: 13,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'noi_dung_chi', labelVi: 'Nội dung tạm ứng / chi phí thanh toán', labelEn: 'Advance or expense purpose', required: true, example: 'Tạm ứng công tác phí gặp khách hàng tại Đà Nẵng', sourceHint: 'manual' },
      { key: 'so_tien_tam_ung', labelVi: 'Số tiền đề nghị (VND)', labelEn: 'Requested amount (VND)', required: true, example: '8.500.000 VND', sourceHint: 'manual' },
      { key: 'thoi_han_hoan_ung', labelVi: 'Thời hạn quyết toán / hoàn ứng', labelEn: 'Settlement deadline', required: true, example: 'Trong vòng 07 ngày làm việc', sourceHint: 'manual' },
    ],
  },
  {
    key: 'employee_asset_handover',
    title: 'Biên bản bàn giao tài sản & thiết bị nhân viên',
    titleEn: 'Employee Asset Handover Minute',
    category: 'internal_team',
    description:
      'Ghi nhận bàn giao máy tính, điện thoại, thẻ ra vào và thiết bị làm việc cho nhân viên: số serial, tình trạng, giá trị và trách nhiệm bảo quản.',
    descriptionEn:
      'Documents company laptop, phone, badge, or equipment issued to an employee with condition, value, and custody responsibilities.',
    legalBasis: 'Bộ luật Dân sự 2015, Bộ luật Lao động 2019 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'employee_asset_handover',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'danh_muc_thiet_bi', labelVi: 'Danh mục tài sản, mã tài sản / số serial', labelEn: 'Asset list & serial numbers', required: true, example: '01 Laptop MacBook Air M3 kèm sạc và thẻ ra vào', sourceHint: 'manual' },
      { key: 'tinh_trang_thiet_bi', labelVi: 'Tình trạng tài sản khi bàn giao', labelEn: 'Condition at handover', required: true, example: 'Mới 98%, hoạt động bình thường', sourceHint: 'manual' },
    ],
  },
  {
    key: 'internal_employee_nda',
    title: 'Cam kết bảo mật thông tin nhân sự',
    titleEn: 'Internal Employee NDA',
    category: 'internal_team',
    description:
      'Cam kết bảo mật dữ liệu khách hàng, bảng giá, mã nguồn, tài liệu tài chính và bí mật kinh doanh dành cho nhân sự nội bộ.',
    descriptionEn:
      'Employee confidentiality commitment protecting customer lists, pricing, source code, financial data, and internal trade secrets.',
    legalBasis: 'Bộ luật Lao động 2019, Bộ luật Dân sự 2015 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'internal_employee_nda',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'vi_tri_cong_tac', labelVi: 'Vị trí công tác / Bộ phận', labelEn: 'Role / Department', required: true, example: 'Chuyên viên kinh doanh - Phòng Kinh doanh', sourceHint: 'manual' },
      { key: 'pham_vi_thong_tin_mat', labelVi: 'Phạm vi thông tin bảo mật', labelEn: 'Confidential information scope', required: true, example: 'Danh sách khách hàng CRM, bảng giá và tài liệu kỹ thuật', sourceHint: 'manual' },
      { key: 'thoi_han_bao_mat', labelVi: 'Thời hạn bảo mật sau khi nghỉ việc', labelEn: 'Post-employment confidentiality period', required: true, example: '24 tháng kể từ ngày chấm dứt làm việc', sourceHint: 'manual' },
    ],
  },
  {
    key: 'company_handbook_ack',
    title: 'Xác nhận đã đọc & tuân thủ Nội quy công ty',
    titleEn: 'Company Handbook / Policy Acknowledgement',
    category: 'internal_team',
    description:
      'Biên bản xác nhận nhân viên mới hoặc toàn công ty đã tiếp nhận, đọc hiểu và cam kết tuân thủ Nội quy lao động, chính sách làm việc và bảo mật.',
    descriptionEn:
      'Onboarding or annual policy acknowledgement confirming the employee received, read, and agrees to follow the company handbook.',
    legalBasis: 'Bộ luật Lao động 2019 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'company_handbook_ack',
    variableCount: 11,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'phien_ban_noi_quy', labelVi: 'Tên và phiên bản Nội quy / Chính sách', labelEn: 'Handbook / policy version', required: true, example: 'Nội quy lao động & Sổ tay nhân viên phiên bản 2026.1', sourceHint: 'manual' },
      { key: 'vi_tri_cong_tac', labelVi: 'Vị trí công tác / Bộ phận', labelEn: 'Role / Department', required: true, example: 'Kỹ sư phần mềm - Phòng Kỹ thuật', sourceHint: 'manual' },
    ],
  },
  {
    key: 'internal_signing_auth',
    title: 'Giấy ủy quyền ký duyệt nội bộ có thời hạn',
    titleEn: 'Time-Bounded Internal Signing Authorization',
    category: 'internal_team',
    description:
      'Ủy quyền nội bộ có giới hạn thời gian và hạn mức để quản lý hoặc kế toán thay mặt Giám đốc ký duyệt đề nghị chi, biên bản bàn giao hoặc đơn hàng.',
    descriptionEn:
      'Time-bounded internal delegation allowing a manager or accountant to approve expenses, handovers, or orders up to a clear limit.',
    legalBasis: 'Bộ luật Dân sự 2015, Luật Doanh nghiệp 2020 và Luật Giao dịch điện tử 2023',
    disclaimerVi:
      'Lưu ý: Mẫu hợp đồng tham khảo dành cho doanh nghiệp nhỏ và vừa tại Việt Nam, không thay thế tư vấn pháp lý chuyên sâu.',
    disclaimerEn:
      'Notice: Reference template for Vietnam SMEs; does not constitute legal advice.',
    drafterKind: 'internal_signing_auth',
    variableCount: 12,
    fieldCount: 6,
    roleCount: 2,
    variables: [
      { key: 'pham_vi_ky_duyet', labelVi: 'Phạm vi chứng từ / hồ sơ được ký duyệt', labelEn: 'Authorized signing scope', required: true, example: 'Ký duyệt phiếu đề nghị tạm ứng và biên bản bàn giao', sourceHint: 'manual' },
      { key: 'han_muc_duyet', labelVi: 'Hạn mức phê duyệt tối đa (VND)', labelEn: 'Maximum approval limit (VND)', required: true, example: '50.000.000 VND / giao dịch', sourceHint: 'manual' },
      { key: 'thoi_han_uy_quyen', labelVi: 'Thời hạn hiệu lực ủy quyền', labelEn: 'Authorization validity period', required: true, example: 'Từ ngày 2026-12-24 đến hết ngày 2027-06-30', sourceHint: 'manual' },
    ],
  },
];

export interface SignStarterTemplatesDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canWrite?: boolean | undefined;
  defaultOrgName?: string | undefined;
  onInstalled?: ((result: SignTemplateInstallStarterCommandResult) => void | Promise<void>) | undefined;
}

type CategoryTranslationKey =
  | 'categoryAll'
  | 'categoryCommercial'
  | 'categoryConfidentiality'
  | 'categorySales'
  | 'categoryHandover'
  | 'categoryLease'
  | 'categoryFreelance'
  | 'categoryAmendment'
  | 'categoryCorporate'
  | 'categoryInternalTeam';

function categoryTranslationKey(category: CategoryFilter): CategoryTranslationKey {
  switch (category) {
    case 'all':
      return 'categoryAll';
    case 'commercial':
      return 'categoryCommercial';
    case 'confidentiality':
      return 'categoryConfidentiality';
    case 'sales':
      return 'categorySales';
    case 'handover':
      return 'categoryHandover';
    case 'lease':
      return 'categoryLease';
    case 'freelance':
      return 'categoryFreelance';
    case 'amendment':
      return 'categoryAmendment';
    case 'corporate':
      return 'categoryCorporate';
    case 'internal_team':
      return 'categoryInternalTeam';
  }
}

export function SignStarterTemplatesDialog({
  open,
  onOpenChange,
  canWrite = true,
  defaultOrgName = '',
  onInstalled,
}: SignStarterTemplatesDialogProps) {
  const t = useTranslations('sign.vnSmeStarterLibrary');
  const locale = useLocale();
  const isVi = locale.toLowerCase().startsWith('vi');

  const [category, setCategory] = useState<CategoryFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedKey, setExpandedKey] = useState<SignVnSmeStarterKey | null>(null);
  const [valuesByKey, setValuesByKey] = useState<Record<string, Record<string, string>>>({});
  const [vyBriefByKey, setVyBriefByKey] = useState<Record<string, string>>({});
  const [vyNoticeByKey, setVyNoticeByKey] = useState<Record<string, string>>({});
  const [vySuggestedByKey, setVySuggestedByKey] = useState<Record<string, string[]>>({});
  const [installingKey, setInstallingKey] = useState<SignVnSmeStarterKey | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Synchronous double-submit lock prevents rapid double clicks from triggering duplicate installs.
  const installingLockRef = useRef(false);

  const startersQuery = useQuery({
    queryKey: ['sign', 'templates', 'vn-sme-starters'],
    queryFn: () => signApi.listStarterTemplates({}),
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const allItems: readonly SignVnSmeStarterItem[] =
    startersQuery.data && startersQuery.data.items.length > 0
      ? startersQuery.data.items
      : FALLBACK_VN_SME_STARTERS;

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allItems.filter((item) => {
      if (category !== 'all' && item.category !== category) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.titleEn.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        item.descriptionEn.toLowerCase().includes(q)
      );
    });
  }, [allItems, category, searchQuery]);

  const getValuesFor = (item: SignVnSmeStarterItem): Record<string, string> => {
    const saved = valuesByKey[item.key] ?? {};
    if (defaultOrgName && !saved.ten_ben_a) {
      return { ten_ben_a: defaultOrgName, ...saved };
    }
    return saved;
  };

  const setVariableValue = (templateKey: SignVnSmeStarterKey, varKey: string, value: string) => {
    setValuesByKey((prev) => ({
      ...prev,
      [templateKey]: {
        ...prev[templateKey],
        [varKey]: value,
      },
    }));
  };

  const installMutation = useMutation({
    mutationFn: async (item: SignVnSmeStarterItem) => {
      setActionError(null);
      setInstallingKey(item.key);
      const rawValues = getValuesFor(item);
      const cleanedValues: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawValues)) {
        const trimmed = v.trim();
        if (trimmed.length > 0) cleanedValues[k] = trimmed;
      }
      return signApi.installVnSmeStarter({
        key: item.key,
        ...(Object.keys(cleanedValues).length > 0 ? { variableValues: cleanedValues } : {}),
      });
    },
    onSuccess: async (result) => {
      await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
      toast(
        t('installedToast', {
          title: result.title,
          roles: String(result.rolesCount),
          fields: String(result.fieldsCount),
        }),
      );
      await onInstalled?.(result);
      onOpenChange(false);
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
    onSettled: () => {
      installingLockRef.current = false;
      setInstallingKey(null);
    },
  });

  const handleInstall = (item: SignVnSmeStarterItem) => {
    if (!canWrite || installingLockRef.current || installMutation.isPending) return;
    installingLockRef.current = true;
    installMutation.mutate(item);
  };

  const vyPrefillMutation = useMutation({
    mutationFn: async (item: SignVnSmeStarterItem) => {
      setActionError(null);
      const brief = (vyBriefByKey[item.key] ?? '').trim();
      const res = await signApi.prefillFromBrief({
        kind: item.drafterKind,
        ...(brief ? { brief } : {}),
        language: isVi ? 'vi' : 'en',
      });
      return { item, res };
    },
    onSuccess: ({ item, res }) => {
      const nextPatch: Record<string, string> = {};
      const suggestedKeys: string[] = [];
      const vars = res.variables;
      const setIfPresent = (varKey: string, val: string | null | undefined) => {
        if (val && val.trim().length > 0) {
          nextPatch[varKey] = val.trim();
          suggestedKeys.push(varKey);
        }
      };

      setIfPresent('ten_ben_a', vars.partyA?.name);
      setIfPresent('mst_ben_a', vars.partyA?.taxCode);
      setIfPresent('dia_chi_ben_a', vars.partyA?.address);
      setIfPresent('dai_dien_ben_a', vars.partyA?.representative);
      setIfPresent('ten_ben_b', vars.partyB?.name);
      setIfPresent('mst_ben_b', vars.partyB?.taxCode);
      setIfPresent('dia_chi_ben_b', vars.partyB?.address);
      setIfPresent('dai_dien_ben_b', vars.partyB?.representative);
      for (const candidate of ['so_hop_dong', 'so_hop_dong_goc', 'so_bao_gia']) {
        if (item.variables.some((v) => v.key === candidate)) {
          setIfPresent(candidate, vars.contractNumber);
        }
      }
      for (const candidate of ['ngay_hieu_luc', 'ngay_nghiem_thu', 'ngay_thanh_ly']) {
        if (item.variables.some((v) => v.key === candidate)) {
          setIfPresent(candidate, vars.effectiveDate);
        }
      }
      setIfPresent('ngay_het_han_moi', vars.expiryDate);

      if (vars.scopeSummary) {
        for (const candidate of [
          'pham_vi_dich_vu',
          'muc_dich_trao_doi',
          'hang_muc_bao_gia',
          'hang_muc_ban_giao',
          'dau_viec_ban_giao',
          'danh_muc_hang_hoa',
          'pham_vi_uy_quyen',
          'noi_dung_chi',
          'danh_muc_thiet_bi',
          'pham_vi_thong_tin_mat',
          'phien_ban_noi_quy',
          'pham_vi_ky_duyet',
        ]) {
          if (item.variables.some((v) => v.key === candidate)) {
            setIfPresent(candidate, vars.scopeSummary);
          }
        }
      }
      if (vars.contractValue) {
        const formatted = `${vars.contractValue} ${vars.currency ?? 'VND'}`;
        for (const candidate of [
          'gia_tri_hop_dong',
          'tong_gia_tri',
          'gia_tri_nghiem_thu',
          'tien_thue_thang',
          'thu_lao_khoan',
          'tong_gia_tri_quyet_toan',
          'so_tien_tam_ung',
          'gia_tri_tai_san',
          'han_muc_duyet',
        ]) {
          if (item.variables.some((v) => v.key === candidate)) {
            setIfPresent(candidate, formatted);
          }
        }
      }

      setValuesByKey((prev) => ({
        ...prev,
        [item.key]: {
          ...prev[item.key],
          ...nextPatch,
        },
      }));
      setVySuggestedByKey((prev) => ({
        ...prev,
        [item.key]: suggestedKeys,
      }));
      setVyNoticeByKey((prev) => ({
        ...prev,
        [item.key]:
          res.status === 'off' || res.status === 'budget'
            ? t('vyOffNotice')
            : res.summary,
      }));
    },
    onError: (err) => {
      setActionError(errorMessage(err));
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('closeButton')}
        className="flex max-h-[90vh] w-[calc(100vw-1rem)] max-w-4xl flex-col gap-3 overflow-hidden p-4 sm:p-6"
      >
        <div
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
          data-testid="sign-sme-starter-library-dialog"
        >
        <DialogHeader className="shrink-0">
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="flex shrink-0 flex-col gap-2.5">
          <div className="space-y-1">
            <Label htmlFor="sign-sme-starter-search">{t('searchLabel')}</Label>
            <Input
              id="sign-sme-starter-search"
              className="min-h-11 md:min-h-9"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('searchPlaceholder')}
              data-testid="sign-sme-starter-search-input"
            />
          </div>

          <div
            className="flex gap-1.5 overflow-x-auto pb-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            role="group"
            tabIndex={0}
            aria-label={t('title')}
            data-testid="sign-sme-starter-category-bar"
          >
            {CATEGORY_ORDER.map((cat) => (
              <Button
                key={cat}
                type="button"
                size="sm"
                variant={category === cat ? 'default' : 'outline'}
                className="min-h-11 shrink-0 md:min-h-9"
                aria-pressed={category === cat}
                onClick={() => setCategory(cat)}
                data-testid={`sign-sme-cat-${cat}`}
              >
                {t(categoryTranslationKey(cat))}
              </Button>
            ))}
          </div>

          {actionError ? <ErrorText>{actionError}</ErrorText> : null}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {filteredItems.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground" data-testid="sign-sme-starter-empty">
              {t('emptyFiltered')}
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {filteredItems.map((item) => {
                const title = isVi ? item.title : item.titleEn;
                const description = isVi ? item.description : item.descriptionEn;
                const disclaimer = isVi ? item.disclaimerVi : item.disclaimerEn;
                const isExpanded = expandedKey === item.key;
                const isInstallingThis = installingKey === item.key && installMutation.isPending;
                const currentValues = getValuesFor(item);
                const missingRequired = item.variables.filter(
                  (v) => v.required && !(currentValues[v.key] ?? '').trim(),
                );
                const suggestedSet = new Set(vySuggestedByKey[item.key] ?? []);
                const vyNotice = vyNoticeByKey[item.key];

                return (
                  <Card
                    key={item.key}
                    className="flex min-w-0 flex-col justify-between border-border bg-card"
                    data-testid={`vn-sme-starter-card-${item.key}`}
                  >
                    <CardHeader className="space-y-1.5 p-3.5 pb-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <CardTitle className="min-w-0 flex-1 text-sm font-semibold text-foreground">
                          {title}
                        </CardTitle>
                        <Badge variant="secondary" className="shrink-0 text-xs">
                          {t(categoryTranslationKey(item.category))}
                        </Badge>
                      </div>
                      <CardDescription className="text-xs text-muted-foreground">
                        {description}
                      </CardDescription>
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <Badge variant="outline" className="text-xs">
                          {t('variablesBadge', { count: String(item.variableCount) })}
                        </Badge>
                        <Badge variant="outline" className="text-xs">
                          {t('fieldsBadge', { count: String(item.fieldCount) })}
                        </Badge>
                      </div>
                    </CardHeader>

                    <CardContent className="space-y-2.5 p-3.5 pt-1">
                      <p className="text-xs text-muted-foreground">{disclaimer}</p>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 flex-1 sm:flex-none md:min-h-9"
                          loading={isInstallingThis}
                          disabled={!canWrite || installMutation.isPending}
                          onClick={() => handleInstall(item)}
                          data-testid={`vn-sme-starter-install-${item.key}`}
                        >
                          {isInstallingThis ? t('installingButton') : t('useTemplateButton')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 flex-1 sm:flex-none md:min-h-9"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedKey(isExpanded ? null : item.key)}
                          data-testid={`vn-sme-starter-vars-toggle-${item.key}`}
                        >
                          {isExpanded ? t('hideVariablesButton') : t('configureVariablesButton')}
                        </Button>
                      </div>

                      {isExpanded ? (
                        <div
                          className="space-y-3 rounded-lg border border-border bg-muted/40 p-3"
                          data-testid={`vn-sme-starter-vars-panel-${item.key}`}
                        >
                          <p className="text-xs font-semibold text-foreground">{t('variablesSectionTitle')}</p>

                          <Alert>
                            <AlertDescription className="text-xs">
                              {missingRequired.length > 0
                                ? t('blankCheckWarning', {
                                    count: String(missingRequired.length),
                                    vars: missingRequired
                                      .map((v) => (isVi ? v.labelVi : v.labelEn))
                                      .slice(0, 4)
                                      .join(', '),
                                  })
                                : t('blankCheckAllFilled')}
                            </AlertDescription>
                          </Alert>

                          <div className="space-y-1.5">
                            <Label htmlFor={`vy-brief-${item.key}`} className="text-xs">
                              {t('vyBriefLabel')}
                            </Label>
                            <Textarea
                              id={`vy-brief-${item.key}`}
                              rows={2}
                              value={vyBriefByKey[item.key] ?? ''}
                              onChange={(e) =>
                                setVyBriefByKey((prev) => ({ ...prev, [item.key]: e.target.value }))
                              }
                              placeholder={t('vyBriefPlaceholder')}
                              data-testid={`vn-sme-vy-brief-${item.key}`}
                            />
                            <AiActionButton
                              type="button"
                              variant="outline"
                              size="sm"
                              aiModule="sign"
                              className="min-h-11 w-full md:min-h-9"
                              loading={vyPrefillMutation.isPending && vyPrefillMutation.variables?.key === item.key}
                              disabled={!canWrite || vyPrefillMutation.isPending}
                              onClick={() => vyPrefillMutation.mutate(item)}
                              data-testid={`vn-sme-vy-prefill-${item.key}`}
                            >
                              {vyPrefillMutation.isPending && vyPrefillMutation.variables?.key === item.key
                                ? t('vyPrefillPending')
                                : t('vyPrefillButton')}
                            </AiActionButton>
                            {vyNotice ? (
                              <p className="text-xs text-muted-foreground" data-testid={`vn-sme-vy-notice-${item.key}`}>
                                {vyNotice}
                              </p>
                            ) : null}
                          </div>

                          <div className="grid grid-cols-1 gap-2">
                            {item.variables.map((variable) => {
                              const inputId = `vn-sme-var-${item.key}-${variable.key}`;
                              return (
                                <div key={variable.key} className="space-y-1">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <Label htmlFor={inputId} className="text-xs">
                                      {isVi ? variable.labelVi : variable.labelEn}
                                      {variable.required ? ' *' : ''}
                                    </Label>
                                    {suggestedSet.has(variable.key) ? (
                                      <Badge variant="secondary" className="text-xs">
                                        {t('vySuggestedBadge')}
                                      </Badge>
                                    ) : null}
                                  </div>
                                  <Input
                                    id={inputId}
                                    className="min-h-11 md:min-h-9"
                                    value={currentValues[variable.key] ?? ''}
                                    placeholder={variable.example}
                                    onChange={(e) => setVariableValue(item.key, variable.key, e.target.value)}
                                    data-testid={`vn-sme-var-input-${item.key}-${variable.key}`}
                                  />
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </div>

        <DialogFooter className="shrink-0">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => onOpenChange(false)}
          >
            {t('closeButton')}
          </Button>
        </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
