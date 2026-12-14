// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy eSign page (/esign). esign-en.ts mirrors this shape.
// Company names, amounts and document numbers are example data.
import type { EsignComparisonCopy } from '../components/apps/esign-comparison';
import type { AppPageCopy } from './app-page';
import { N } from './roster';

export const esignVi = {
  appName: 'Ludy eSign',
  meta: {
    title: 'Ludy eSign: ký hợp đồng qua Zalo & QR, thu cọc VietQR tự động',
    description:
      'Ký PDF và Word (.docx) trên điện thoại qua Zalo hoặc QR tại quầy, thu cọc VietQR 36 ngân hàng, rà điều khoản AI và xuất ZIP kiểm toán.',
  },
  ogTitle: 'Ký hợp đồng qua Zalo & QR. Nhận cọc ngay.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Ký hợp đồng qua Zalo & QR. Nhận cọc ngay.',
    lead: `Gửi PDF hoặc Word, ký mượt trên điện thoại và thu cọc VietQR 36 ngân hàng. ${N.gm} rà rủi ro, bạn duyệt gửi.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự host AGPL-3.0 miễn phí.',
  },
  how: {
    title: 'Bốn bước đến hợp đồng niêm phong',
    lead: 'Xem thử góc nhìn người ký trước gửi; gợi ý gửi giờ hành chính VN & lịch nhắc .ics khi tắt AI.',
    steps: [
      { name: 'Chọn mẫu hoặc tải tệp', body: '9 mẫu SME, 5 bộ hồ sơ SME nhiều tệp, tạo biến thể mẫu 1 chạm & tự điền MST từ CRM.', outcome: 'Hồ sơ sẵn sàng', tone: 'neutral' as const },
      { name: 'Đặt ô ký và duyệt', body: 'Đặt ô ký, ký nháy mọi trang nhiều bên; kiểm tra trước gửi (SĐT VN, MST 10/13 số).', outcome: 'Sẵn sàng gửi', tone: 'accent' as const },
      { name: 'Gửi qua Zalo hoặc QR', body: 'Zalo PIN, hàng đợi ký quầy, lưu nháp & khôi phục 1 chạm, báo ô thiếu & nhảy 1 chạm.', outcome: 'Đã gửi ký', tone: 'ok' as const },
      { name: 'Niêm phong & thu cọc', body: 'VietQR nhiều đợt, gói .zip, bảng điểm hồ sơ Q1-Q4, CSV & in biên bản bàn giao A4.', outcome: 'Niêm phong xong', tone: 'ok' as const },
    ],
  },
  groups: {
    title: 'Việc Ludy eSign làm hôm nay',
    lead: 'Bảng câu trả lời & bảng giá đã ký, tiến độ gửi lô theo chi nhánh/trạng thái, in/CSV điểm danh & chép lời nhắc nhóm.',
    items: [
      {
        id: 'mau-tai-lieu-va-soan-thao',
        title: '9 mẫu SME, lưu hợp đồng đã gửi thành mẫu',
        lead: 'Gói hồ sơ theo ngành, tạo bộ nhiều tệp 1 chạm; biên bản nghiệm thu & thanh lý 1 chạm.',
        points: [
          'Sổ số hợp đồng: gợi ý số tiếp theo, báo trùng/bỏ số & CSV cho kế toán',
          'Danh bạ người ký, nhân bản đổi đối tác & dọn mẫu không dùng, ít ký, trùng tên',
        ],
      },
      {
        id: 'chuyen-tu-quy-trinh-ludy',
        title: 'Bảng giá, thu & nhắc cọc VietQR, Kế toán',
        lead: 'Mốc cọc từ báo giá, lịch thu VietQR nhiều đợt, CSV kế toán & xuất quý .xlsx/PDF.',
        points: [
          'Bảng giá tương tác VAT, mở Ludy Projects 1 chạm; bảng điểm kế toán Q1-Q4 & in A4',
          'VietQR cọc động 36 NH (QR từng mốc), công nợ VietQR & nháp hoá đơn 1 chạm',
        ],
      },
      {
        id: 'ky-qua-zalo-truc-tiep-va-tai-quay',
        title: 'Ký dẫn đường, hàng đợi hẹn gửi & QR',
        lead: 'Hàng đợi hẹn gửi giờ VN (60 ngày): đổi giờ, hủy về nháp, gửi ngay lẻ/lô & chép báo trước Zalo.',
        points: [
          'PDF form 2 bước, giấy tờ đính kèm, trạng thái đã xem & biên nhận QR Zalo sau ký',
          'Link ký sắp hết hạn: gia hạn +3/+7 ngày theo lô & nhắc ký Zalo 1 chạm',
        ],
      },
      {
        id: 'niem-phong-kyc-va-xac-minh',
        title: 'Niêm phong, in phiếu xác minh 1 trang & Kho',
        lead: 'Xác minh QR không cần đăng nhập, cổng tra cứu khách & lưu hợp đồng ký giấy vào Kho.',
        points: [
          'Làm sạch nền ảnh chữ ký, đối ký 1 chạm; thư mục Q1-Q4 1 chạm, xếp lô & CSV Kho',
          'Hồ sơ đối tác (công nợ theo tiền tệ, CSV & bản in) & chuỗi hợp đồng theo đối tác',
        ],
      },
      {
        id: 'theo-doi-gia-han-va-vy',
        title: 'Lịch gia hạn, nhắc Zalo/SMS 1 chạm & sổ tay',
        lead: 'Nhịp chuyển đổi ký, lọc kẹt >48h, Bản tin tuần theo nhân viên chép Zalo & phụ lục gia hạn.',
        points: [
          'So sánh cũ-mới (giá trị, ngày/hở hạn, cọc/TK, đợt) & lọc tiến độ theo nhân viên',
          'Hợp đồng cần liên hệ lại: từ chối, hết hạn, hủy 30/90 ngày, giá trị theo tiền tệ',
        ],
      },
      {
        id: 'tich-hop-webhook-mcp-va-api',
        title: 'Webhook bảo mật, MCP & REST API',
        lead: 'Kết nối ERP/AI ngoài với phân quyền tối thiểu, tách tổ chức.',
        points: [
          'Webhook HTTPS có chữ ký HMAC (không kèm PDF hay hồ sơ HR), xoay khoá 24 giờ',
          '4 công cụ MCP chỉ đọc và REST API tải bản niêm phong, tạo nháp chờ duyệt gửi',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Các mục chờ thẩm định pháp lý hoặc tài khoản đối tác.',
    label: 'Sắp ra mắt',
    items: [
      {
        title: 'Chữ ký số công cộng VNPT, Viettel, MISA (PAdES-LTV)',
        body: 'Thử nghiệm PAdES-LTV ngoại tuyến đã sẵn sàng; kết nối CA trực tiếp chờ tài khoản đối tác.',
      },
      {
        title: 'Hợp đồng lao động điện tử (NĐ 337/2025) & VNeID',
        body: 'Hồ sơ nhân sự đã khoá quyền xem; kết nối Bộ Nội vụ và VNeID mở sau thẩm định pháp lý.',
      },
    ],
  },
  coworker: {
    title: `${N.gm} làm gì trong Ludy eSign`,
    lead: `${N.gm} là đồng nghiệp AI điều phối trên Ludy, chạy trong ngân sách; bạn xác nhận mọi áp dụng, lịch hẹn gửi & lần gửi. Tắt AI đủ 100%.`,
    doesTitle: `${N.gm} làm`,
    does: [
      'Tóm tắt hồ sơ đối tác, gia hạn & cọc; rà luồng xem thử, MST/lệch tổng & ô biến thể',
      'Gợi ý giờ hành chính 1 chạm; nháp báo trước Zalo (chép), lời mời, nhắc nhóm, bàn giao',
      'Gợi ý ô ký; nháp việc Ludy Projects, ghi chú thanh toán, nhắc hạn ký, tin liên hệ lại',
    ],
    doesNotTitle: `${N.gm} không làm`,
    doesNot: [
      'Không tự gửi hợp đồng hay tin nhắc, tự hẹn gửi, duyệt nội bộ, tạo dự án/hoá đơn',
      'Không tự thêm ô, sửa công thức tiền, tài khoản VietQR hay tệp PDF đã niêm phong',
      'Không chạy AI trên trang ký công khai, không lộ hồ sơ mật hay thay luật sư',
    ],
  },
  audience: {
    title: 'Ludy eSign dành cho ai',
    lead: 'Gọn nhẹ cho doanh nghiệp nhỏ, nối phòng ban & tự host.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ & hộ kinh doanh', body: '9 mẫu SME, in standee QR A5/A4/2-up/4-up, tạo việc nhắc nghĩa vụ lên Công việc & thu VietQR.' },
      { title: 'Bán hàng, dự án, kế toán & nhân sự', body: 'Thống kê tỷ lệ & tốc độ ký theo nhân viên/mẫu (CSV UTF-8), gộp nhiều đợt thành 1 hoá đơn & khoá HR.' },
      { title: 'Đội kỹ thuật & tổ chức tự cài đặt', body: 'Mã nguồn mở AGPL-3.0 chạy bằng Docker Compose, sẵn Webhook, MCP và REST API.' },
    ],
  },
  faq: {
    title: 'Câu hỏi về Ludy eSign',
    items: [
      {
        q: 'Chữ ký trên Ludy eSign có giá trị pháp lý như thế nào?',
        a: 'Chữ ký điện tử kèm SHA-256, quét QR hoặc tải PDF xác minh không đăng nhập theo Luật GDĐT 20/2023/QH15. CA công cộng (PAdES-LTV) chờ kết nối.',
      },
      {
        q: 'Khách ký qua Zalo hoặc quét QR có cần tài khoản không?',
        a: 'Không. Mở link Zalo/QR: thẻ tóm tắt 3 dòng trước ký, chọn tiếng Việt/Anh, đọc gọn chỉnh cỡ chữ, tìm không dấu, xem lại & tải bản xem trước, không tài khoản.',
      },
      {
        q: 'Tắt AI thì các tính năng ký có chạy bình thường không?',
        a: 'Có: đến giờ hẹn tự rà lại nội dung & duyệt trước khi gửi, tải nhanh PDF nhiều trang, ngưỡng duyệt VND, gói bàn giao khách .zip & chép tin bàn giao Zalo/email.',
      },
      {
        q: 'VietQR sau ký có giữ tiền hộ hay chặn việc ký không?',
        a: 'Không. QR cọc chỉ hiện cho khách sau ký và tiền về thẳng bạn; nội bộ có nhắc thu VietQR tự động, hàng đợi cọc quá hạn theo nhóm ngày & sao chép nhắc Zalo/SMS.',
      },
    ],
  },
  cta: {
    title: 'Ký hợp đồng nhanh và nhận cọc gọn hơn',
    body: 'Dùng thử Ludy Cloud miễn phí trong 1 phút, hoặc tự host bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Bản thử Ludy eSign: ký, đóng dấu đỏ, quét QR CCCD và rà điều khoản',
      tablistLabel: 'Chế độ xem Ludy eSign',
      docTitle: 'Gạo Sạch Mekong · Q4/2026',
      tabs: [
        { id: 'sign' as const, label: 'Ký & Đóng dấu' },
        { id: 'qr' as const, label: 'Quét QR & CCCD' },
        { id: 'vy' as const, label: `${N.gm} rà điều khoản` },
      ],
      sign: {
        statusPending: 'Chờ ký',
        statusSealed: 'Đã niêm phong · SHA-256',
        ctaSign: 'Thử ký ngay',
        ctaReset: 'Ký lại',
        sigZoneHint: 'Chạm để ký & đóng dấu',
        signerName: 'Trần Thị Hoa',
        stampTop1: 'GẠO SẠCH',
        stampTop2: 'MEKONG',
        stampMid: 'ĐÃ KÝ',
        vietqrTitle: 'VietQR · 36 ngân hàng',
        vietqrAmount: '9.720.000 VND',
        vietqrCode: 'CK-8K2M4P',
        vietqrBadge: 'Cọc 30%',
      },
      qr: {
        kioskTitle: 'QR tại quầy',
        kioskBadge: 'Quét bằng camera',
        kioskUrl: 'qr.ludy.vn/quay',
        cccdTitle: 'CCCD · Mặt trước',
        cccdMask: '********4821',
        gpsBadge: 'Đã xoá GPS',
        otpBadge: 'Không CAPTCHA',
      },
      vy: {
        badgeReview: `${N.gm} · 5/6`,
        badgePass: `${N.gm} · 6/6`,
        riskBadge: 'Phạt quá 8% · Gợi ý sửa',
        appliedBadge: 'Đã áp dụng · Phạt ≤ 8%',
        riskRule: 'Điều 301: trần phạt ≤ 8%',
        reviewBadge: '5/6 đạt chuẩn',
        passBadge: '6/6 đạt chuẩn',
        applyBtn: 'Áp dụng gợi ý',
        undoBtn: 'Hoàn tác',
        financeBadge: 'Chuyển Kế toán · 36 ngân hàng',
        vietqrCode: 'CK-8K2M4P',
      },
    },
    templatesAndDrafting: {
      title: 'Word (.docx) sang PDF A4, Biến thể mẫu & Xem thử',
      sub: 'Nhân bản biến thể mẫu 1 chạm (giữ biến .docx nhiều tệp, vai trò, ô điều kiện/công thức, tách riêng link ký & cổng mẫu) · Xem thử Người ký/Duyệt/CC (máy tính & điện thoại 375 px, Việt/Anh): ô điều kiện, công thức, bảng giá & thẻ cọc VietQR ngay trên trình duyệt',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Chữ ký',
      stampBadge: 'Dấu đỏ',
      starterKinds: ['NDA 2 chiều', 'Dịch vụ', 'Thuê nhà', 'Nghiệm thu', 'Thanh lý', 'CTV'],
    },
    handoffs: {
      title: 'Zalo OA & VietQR 36 ngân hàng',
      sub: 'Giờ hành chính (.ics) · mẫu nhắc Zalo/Email theo loại · tiến độ người ký & tự dừng nhắc',
      zaloHeader: 'Zalo OA · Gạo Sạch Mekong',
      zaloLive: 'Đang hoạt động',
      zaloCardTitle: 'Hợp đồng cung ứng Q4/2026',
      zaloCta: 'Chạm để ký',
      vietqrTitle: 'VietQR',
      vietqrBanks: '36 ngân hàng',
      vietqrCode: 'CK-8K2M4P',
      vietqrBadge: 'Khớp sao kê',
    },
    ceremony: {
      title: 'Standee QR in sẵn & Quầy 5 phút',
      sub: 'In A5/A4/2-up/4-up tự ký · Màn hình quầy đổi QR 5 phút',
      qrBadge: 'Quét QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'Đã xoá GPS',
    },
    sealing: {
      title: 'Niêm phong SHA-256, bảng câu trả lời & Kho Q1-Q4',
      sub: 'Xác minh QR · Lưu lô PDF ký giấy · Thư mục gắn sao · Bảng câu trả lời biểu mẫu/bảng giá & CSV UTF-8 an toàn công thức (link trực tiếp, cổng mẫu, gửi lô, mẫu, thư mục; tự rà MST/lệch tổng)',
      badge: 'SHA-256',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Đã ký', 'Thư mục Q1-Q4', 'Biên bản A4'],
    },
    obligationsAndPlaybook: {
      title: 'Lịch gia hạn, so sánh cũ-mới & sổ tay',
      sub: 'Lịch gia hạn & phí định kỳ theo tháng/quý · Sổ tay kiểm giá trị/VAT',
      milestones: ['So sánh cũ-mới', 'Nhắc cọc & >48h', 'Phụ lục 1 chạm'],
      diffOld: 'Phạt 12%',
      diffNew: 'Phạt ≤ 8%',
      lineageCode: '2026 -> 2027',
    },
    integrations: {
      title: 'Webhook, REST API & MCP',
      sub: 'Tách biệt theo tổ chức',
      hubLabel: 'Ludy eSign',
      nodes: [
        { code: 'Webhook', meta: 'HMAC-SHA256' },
        { code: 'REST API', meta: 'sign:read' },
        { code: 'MCP', meta: 'ludy.read' },
      ],
    },
  },
  comparison: {
    title: 'So sánh Ludy eSign với Documenso, DocuSign & MISA',
    lead: 'Đối chiếu nhanh các tính năng thiết yếu cho SME tại Việt Nam.',
    caption: 'So sánh 9 tiêu chí: Ludy eSign, Documenso, DocuSign & MISA AMIS WeSign.',
    capabilityLabel: 'Tiêu chí',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL tự cài đặt' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'SaaS toàn cầu' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'SaaS VN + CA' },
    ],
    rows: [
      { id: 'self-host-licensing', label: 'Tự cài đặt & thương hiệu riêng', values: ['AGPL-3.0, 0 phí ghế, logo riêng', 'Bản CE tự cài; logo trả phí', 'Chỉ SaaS đóng, phí theo năm', 'SaaS năm + gói lượt ký & CA'] },
      { id: 'zalo-qr-handoff', label: 'Zalo OA, ký dẫn đường & form 2 bước', values: ['Zalo PIN, standee QR A5/A4, tóm tắt 3 dòng & .ics', 'Chỉ email và link trực tiếp', 'Email/SMS, không Zalo OA', 'Email, SMS và Zalo ZNS trả phí'] },
      { id: 'docx-multi-doc', label: 'Word (.docx), kho điều khoản & bảng giá', values: ['9 mẫu SME, 5 bộ hồ sơ, kiểm SĐT/MST & duyệt VND', 'LibreOffice; chưa gửi lô/VAT', 'Đủ tính năng ở gói Pro/IAM', 'Word & ký lô; chưa có VAT'] },
      { id: 'post-sign-vietqr', label: 'Đặt cọc VietQR động & kế toán', values: ['VietQR đợt, nhắc cọc quá hạn, gộp hoá đơn & Q1-Q4', 'Không hỗ trợ thu tiền/VietQR', 'Thẻ/ACH gói cao, không VietQR', 'Tách riêng sang AMIS Kế toán'] },
      { id: 'vn-signatures-kyc', label: 'Ký nháy, con dấu đỏ & CCCD', values: ['Ký nháy nhiều bên, dấu đỏ, đối ký 1 chạm & CCCD', 'Ký nháy tay, không kiểm KYC', 'Dấu gói cao, không kiểm CCCD', 'Ký nháy, dấu đỏ & eKYC CCCD'] },
      { id: 'public-ca-decree-337', label: 'Chữ ký số công cộng VN (CA)', values: ['Sandbox PAdES; CA sắp mở', 'X.509 chung, không CA VN', 'CA quốc tế, không Bộ Nội vụ', 'Tích hợp sẵn MISA eSign CA'] },
      { id: 'ai-coworker-parity', label: 'Đồng nghiệp AI & tắt AI', values: [`${N.gm} theo ngân sách; tắt AI đủ`, 'AI giới hạn, không sổ tay VN', 'Iris AI gói IAM, không tắt AI', 'Trình ký mẫu, chưa kèm AI'] },
      { id: 'renewal-addendum-chain', label: 'Radar gia hạn, cọc & so sánh sửa', values: ['Radar, so sánh giá trị/cọc cũ-mới, CSV & phụ lục', 'Hồ sơ rời, không so sánh sửa', 'Gia hạn ở gói IAM cao cấp', 'Có phụ lục, không so sánh từ'] },
      { id: 'audit-dossier-zip', label: 'Kho hợp đồng, xác minh QR & ZIP', values: ['Thư mục Q1-Q4, xếp lô CSV, lưu giấy, QR & ZIP', 'Tìm tiêu đề và tải PDF lẻ', 'Tìm AI & xuất lô ở gói cao', 'Tra cứu trạng thái trên AMIS'] },
    ],
    note: 'Đối chiếu tính năng đang chạy trên Ludy eSign và tài liệu công khai 12/2026; CA ở mục Sắp ra mắt.',
  },
} satisfies AppPageCopy & { fragments: object; comparison: EsignComparisonCopy };

export type EsignCopy = typeof esignVi;
