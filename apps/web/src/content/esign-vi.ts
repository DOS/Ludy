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
      'Ký hợp đồng PDF và Word (.docx) trên điện thoại qua Zalo hoặc QR tại quầy, nhận cọc VietQR 36 ngân hàng, rà điều khoản cùng AI và xuất ZIP kiểm toán.',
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
    lead: 'Chạy ngay với bộ mặc định cho SME, kể cả khi tắt AI.',
    steps: [
      { name: 'Chọn mẫu hoặc tải tệp', body: 'Dùng 6 mẫu SME, kho điều khoản dùng lại, nhân bản 1 chạm hoặc tải PDF/Word.', outcome: 'Hồ sơ sẵn sàng', tone: 'neutral' as const },
      { name: 'Đặt ô ký và duyệt', body: 'Đặt ô ký, bảng giá VAT, danh sách giấy tờ đính kèm và rà sổ tay trước khi gửi.', outcome: 'Sẵn sàng gửi', tone: 'accent' as const },
      { name: 'Gửi qua Zalo hoặc QR', body: 'Gửi Zalo kèm mã PIN, QR hay form 2 bước; lọc kẹt >48h & nhắc ký Zalo 1 chạm.', outcome: 'Đã gửi ký', tone: 'ok' as const },
      { name: 'Niêm phong & thu cọc', body: 'Đối ký 1 chạm, quét QR xác minh SHA-256, VietQR nhiều đợt & mở Ludy Projects.', outcome: 'Niêm phong xong', tone: 'ok' as const },
    ],
  },
  groups: {
    title: 'Việc Ludy eSign làm hôm nay',
    lead: 'Đủ quy trình từ soạn hợp đồng, ký trên điện thoại đến thu cọc và lưu kiểm toán.',
    items: [
      {
        id: 'mau-tai-lieu-va-soan-thao',
        title: '6 mẫu SME, Word (.docx) & kho điều khoản',
        lead: 'Dùng 6 mẫu sẵn, tệp Word hoặc chèn nhanh kho điều khoản SME, nhân bản 1 chạm.',
        points: [
          '6 mẫu SME Việt Nam, kho điều khoản dùng lại và nhân bản hợp đồng 1 chạm',
          'Chuyển Word (.docx) sang PDF A4, gửi theo lô, danh bạ người ký & so sánh sửa',
        ],
      },
      {
        id: 'chuyen-tu-quy-trinh-ludy',
        title: 'Bảng giá tương tác, Zalo OA & VietQR động',
        lead: 'Chọn gói tính VAT, lịch thu VietQR nhiều đợt, nháp hoá đơn & mở dự án 1 chạm.',
        points: [
          'Bảng giá tương tác tự tính VAT, nối Engage, Zalo OA & mở Ludy Projects 1 chạm',
          'VietQR cọc động 36 ngân hàng nhiều đợt (QR từng mốc) & nháp hoá đơn 1 chạm',
        ],
      },
      {
        id: 'ky-qua-zalo-truc-tiep-va-tai-quay',
        title: 'Ký dẫn đường, form 2 bước & giấy tờ',
        lead: 'Ký dẫn đường, mã PIN qua Zalo, form 2 bước, giấy tờ đính kèm & đối ký 1 chạm.',
        points: [
          'Link PDF form 2 bước (kiểm SĐT/CCCD/MST), danh sách giấy tờ đính kèm & QR quầy',
          'Ký dẫn đường, trạng thái đã xem, nhắc ký Zalo 1 chạm & bộ đối ký lưu sẵn',
        ],
      },
      {
        id: 'niem-phong-kyc-va-xac-minh',
        title: 'Niêm phong SHA-256, xác minh QR & Kho',
        lead: 'Xác minh QR không cần đăng nhập, lưu hợp đồng ký giấy vào Kho & xuất ZIP quý.',
        points: [
          'Làm sạch nền ảnh chữ ký để đối ký 1 chạm; quét QR hoặc tải PDF xác minh SHA-256',
          'Lưu hợp đồng ký giấy ngoài vào Kho, CCCD xoá GPS, thư mục gắn sao & xuất ZIP',
        ],
      },
      {
        id: 'theo-doi-gia-han-va-vy',
        title: 'Nhịp chuyển đổi, Radar cọc & sổ tay SME',
        lead: 'Theo dõi nhịp chuyển đổi ký, lọc kẹt >48h, Radar gia hạn & cọc với tóm tắt 3 dòng.',
        points: [
          'Nhịp chuyển đổi ký, lọc kẹt >48h, Radar gia hạn & nhắc ký Zalo 1 chạm',
          'Sổ tay 6 quy tắc SME (trần phạt 8% Điều 301), tóm tắt 3 dòng & phụ lục 1 chạm',
        ],
      },
      {
        id: 'tich-hop-webhook-mcp-va-api',
        title: 'Webhook bảo mật, MCP & REST API',
        lead: 'Kết nối ERP hoặc AI ngoài với phân quyền tối thiểu và tách biệt tổ chức.',
        points: [
          'Webhook HTTPS có chữ ký HMAC (không kèm PDF hay hồ sơ HR), xoay khoá 24 giờ',
          '4 công cụ MCP chỉ đọc và REST API tải bản niêm phong, tạo nháp chờ duyệt gửi',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Các hạng mục chờ thẩm định pháp lý hoặc đối tác trước khi mở rộng.',
    label: 'Sắp ra mắt',
    items: [
      {
        title: 'Chữ ký số công cộng VNPT, Viettel, MISA (PAdES-LTV)',
        body: 'Chế độ thử nghiệm PAdES-LTV ngoại tuyến đã có sẵn. Kết nối CA trực tiếp đang chờ tài khoản đối tác.',
      },
      {
        title: 'Hợp đồng lao động điện tử (NĐ 337/2025) & VNeID',
        body: 'Hồ sơ nhân sự đã khoá quyền xem chặt. Kết nối Bộ Nội vụ và VNeID mở sau thẩm định pháp lý.',
      },
    ],
  },
  coworker: {
    title: `${N.gm} làm gì trong Ludy eSign`,
    lead: `${N.gm} là đồng nghiệp AI điều phối trên Ludy, chạy trong ngân sách khi bạn yêu cầu. Tắt AI vẫn chạy đủ 100% luồng cốt lõi.`,
    doesTitle: `${N.gm} làm`,
    does: [
      'Kiểm tra độ rõ ảnh chữ ký, dấu đỏ và đối chiếu đủ danh sách giấy tờ đính kèm',
      'Rà sổ tay 6 quy tắc SME, gợi ý câu sửa và tóm tắt 3 dòng tỷ lệ ký, gia hạn, cọc',
      'Gợi ý ô ký PDF form 2 bước, soạn nháp việc Ludy Projects & ghi chú thanh toán',
    ],
    doesNotTitle: `${N.gm} không làm`,
    doesNot: [
      'Không tự gửi hợp đồng, tự duyệt nội bộ, tự tạo dự án hay hoá đơn Kế toán',
      'Không tự sửa công thức tiền, tài khoản VietQR hay tệp PDF đã niêm phong',
      'Không chạy AI trên trang ký công khai, không lộ hồ sơ mật hay thay luật sư',
    ],
  },
  audience: {
    title: 'Ludy eSign dành cho ai',
    lead: 'Gọn nhẹ cho chủ doanh nghiệp nhỏ, nối liền phòng ban hoặc tự host.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ & hộ kinh doanh', body: 'Dùng 6 mẫu SME, gửi Zalo hoặc QR tại quầy, đóng dấu đỏ và thu cọc VietQR không cần AI.' },
      { title: 'Bán hàng, dự án, kế toán & nhân sự', body: 'Nối Engage, Zalo OA, mở Ludy Projects 1 chạm, nháp hoá đơn, lưu bản giấy & khoá HR.' },
      { title: 'Đội kỹ thuật & tổ chức tự cài đặt', body: 'Mã nguồn mở AGPL-3.0 chạy bằng Docker Compose, sẵn Webhook, MCP và REST API.' },
    ],
  },
  faq: {
    title: 'Câu hỏi về Ludy eSign',
    items: [
      {
        q: 'Chữ ký trên Ludy eSign có giá trị pháp lý như thế nào?',
        a: 'Chữ ký điện tử kèm SHA-256, quét QR hoặc tải PDF xác minh không cần đăng nhập theo Luật GDĐT 20/2023/QH15. CA công cộng (PAdES-LTV) đang chờ bật kết nối.',
      },
      {
        q: 'Khách ký qua Zalo hoặc quét QR có cần tài khoản không?',
        a: 'Không. Khách mở link Zalo (có thể khoá mã PIN), email hoặc quét QR tại quầy để ký ngay trên điện thoại, không cần tài khoản hay vượt CAPTCHA.',
      },
      {
        q: 'Tắt AI thì các tính năng ký có chạy bình thường không?',
        a: `Có. Word, 6 mẫu SME, QR tại quầy, Zalo OA, VietQR 36 ngân hàng, kho tìm kiếm và ZIP kiểm toán chạy 100% không cần AI. ${N.gm} chỉ là tuỳ chọn.`,
      },
      {
        q: 'VietQR sau ký có giữ tiền hộ hay chặn việc ký không?',
        a: 'Không. Bảng giá tự tính VAT khi ký; thẻ VietQR cọc động nhiều đợt (QR từng mốc) chỉ hiện sau ký xong. Tiền về thẳng tài khoản bạn, không giữ hộ.',
      },
    ],
  },
  cta: {
    title: 'Ký hợp đồng nhanh và nhận cọc gọn hơn',
    body: 'Dùng thử Ludy Cloud miễn phí trong 1 phút, hoặc tự cài đặt mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Bản thử tương tác Ludy eSign: ký, đóng dấu đỏ, quét QR CCCD và rà điều khoản',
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
      title: 'Word (.docx) sang PDF A4',
      sub: '6 mẫu SME · Công thức VAT',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Chữ ký',
      stampBadge: 'Dấu đỏ',
      starterKinds: ['NDA 2 chiều', 'Dịch vụ', 'Thuê nhà', 'Nghiệm thu', 'Thanh lý', 'CTV'],
    },
    handoffs: {
      title: 'Zalo OA & VietQR 36 ngân hàng',
      sub: 'Ký xong là thu cọc ngay',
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
      title: 'QR tại quầy & Chụp CCCD',
      sub: 'Không tài khoản · Không CAPTCHA',
      qrBadge: 'Quét QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'Đã xoá GPS',
    },
    sealing: {
      title: 'Niêm phong SHA-256',
      sub: 'Xác minh QR công khai · ZIP kiểm toán',
      badge: 'SHA-256',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Đã ký', 'Xác minh QR', 'ZIP quý'],
    },
    obligationsAndPlaybook: {
      title: 'Radar gia hạn, cọc VietQR & rà rủi ro',
      sub: `Tóm tắt 3 dòng ${N.gm} · Sổ tay 6 quy tắc`,
      milestones: ['Nhịp ký & >48h', 'Radar hạn & cọc', 'Gia hạn 1 chạm'],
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
    caption: 'Bảng so sánh 9 tiêu chí giữa Ludy eSign, Documenso, DocuSign và MISA AMIS WeSign.',
    capabilityLabel: 'Tiêu chí',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL tự cài đặt' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'SaaS toàn cầu' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'SaaS VN + CA' },
    ],
    rows: [
      { id: 'self-host-licensing', label: 'Tự cài đặt & thương hiệu riêng', values: ['AGPL-3.0, 0 phí ghế, logo riêng', 'Bản CE tự cài; logo trả phí', 'Chỉ SaaS đóng, phí theo năm', 'SaaS năm + gói lượt ký & CA'] },
      { id: 'zalo-qr-handoff', label: 'Zalo OA, ký dẫn đường & form 2 bước', values: ['Zalo OA, mã PIN, đã xem, nhắc 1 chạm & form 2 bước', 'Chỉ email và link trực tiếp', 'Email/SMS, không Zalo OA', 'Email, SMS và Zalo ZNS trả phí'] },
      { id: 'docx-multi-doc', label: 'Word (.docx), kho điều khoản & bảng giá', values: ['Word, kho điều khoản, nhân bản & bảng giá VAT', 'LibreOffice; chưa gửi lô/VAT', 'Đủ tính năng ở gói Pro/IAM', 'Word & ký lô; chưa có VAT'] },
      { id: 'post-sign-vietqr', label: 'Đặt cọc VietQR động & kế toán', values: ['VietQR nhiều đợt 36 NH + nháp hoá đơn & Projects', 'Không hỗ trợ thu tiền/VietQR', 'Thẻ/ACH gói cao, không VietQR', 'Tách riêng sang AMIS Kế toán'] },
      { id: 'vn-signatures-kyc', label: 'Ký nháy, con dấu đỏ & CCCD', values: ['Lọc nền dấu đỏ, đối ký 1 chạm, giấy tờ & CCCD', 'Ký nháy tay, không kiểm KYC', 'Dấu gói cao, không kiểm CCCD', 'Ký nháy, dấu đỏ & eKYC CCCD'] },
      { id: 'public-ca-decree-337', label: 'Chữ ký số công cộng VN (CA)', values: ['Sandbox PAdES; CA sắp mở', 'X.509 chung, không CA VN', 'CA quốc tế, không Bộ Nội vụ', 'Tích hợp sẵn MISA eSign CA'] },
      { id: 'ai-coworker-parity', label: 'Đồng nghiệp AI & tắt AI', values: [`${N.gm} theo ngân sách; tắt AI đủ`, 'AI giới hạn, không sổ tay VN', 'Iris AI gói IAM, không tắt AI', 'Trình ký mẫu, chưa kèm AI'] },
      { id: 'renewal-addendum-chain', label: 'Radar gia hạn, cọc & so sánh sửa', values: ['Nhịp ký, lọc >48h, Radar gia hạn & tóm tắt 3 dòng', 'Hồ sơ rời, không so sánh sửa', 'Gia hạn ở gói IAM cao cấp', 'Có phụ lục, không so sánh từ'] },
      { id: 'audit-dossier-zip', label: 'Kho hợp đồng, xác minh QR & ZIP', values: ['Kho hợp đồng giấy, xác minh QR, thư mục & ZIP quý', 'Tìm tiêu đề và tải PDF lẻ', 'Tìm AI & xuất lô ở gói cao', 'Tra cứu trạng thái trên AMIS'] },
    ],
    note: 'Đối chiếu tính năng đang chạy trên Ludy eSign và tài liệu công khai tháng 12/2026. CA công cộng nằm ở mục Sắp ra mắt.',
  },
} satisfies AppPageCopy & { fragments: object; comparison: EsignComparisonCopy };

export type EsignCopy = typeof esignVi;
