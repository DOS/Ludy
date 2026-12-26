// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese Ludy eSign copy (/esign); esign-en.ts mirrors shape. Example data.
import type { EsignComparisonCopy } from '../components/apps/esign-comparison';
import type { AppPageCopy } from './app-page';
import { N } from './roster';

export const esignVi = {
  appName: 'Ludy eSign',
  meta: {
    title: 'Ludy eSign: ký hợp đồng qua Zalo, mã QR và thu cọc VietQR tự động',
    description:
      'Gửi hợp đồng PDF hoặc Word qua Zalo và mã QR, khách ký mượt trên điện thoại, thu cọc VietQR 36 ngân hàng, rà điều khoản cùng AI và xuất trọn bộ hồ sơ lưu kho.',
  },
  ogTitle: 'Ký hợp đồng qua Zalo, QR và thu cọc VietQR.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Ký hợp đồng qua Zalo, QR và thu cọc VietQR.',
    lead: `Gửi PDF hay Word, khách ký ngay trên điện thoại và chuyển cọc VietQR 36 ngân hàng. ${N.gm} rà rủi ro để bạn duyệt gửi.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự cài mã nguồn mở AGPL-3.0.',
  },
  how: {
    title: 'Bốn bước ký hợp đồng nhanh trên điện thoại',
    lead: 'Xem thử đúng góc nhìn người ký trước khi gửi; tắt AI vẫn dùng trọn mọi tính năng.',
    steps: [
      { name: 'Chọn mẫu hoặc tải tệp', body: 'Dùng 10 mẫu SME sẵn có hoặc tải PDF, Word; tự điền thông tin đối tác từ CRM.', outcome: 'Hồ sơ sẵn sàng', tone: 'neutral' as const },
      { name: 'Đặt ô ký và rà lại', body: 'Kéo thả ô ký, dấu đỏ, ký nháy từng trang và kiểm tra số điện thoại, MST.', outcome: 'Sẵn sàng gửi', tone: 'accent' as const },
      { name: 'Gửi qua Zalo hoặc QR', body: 'Gửi link Zalo OA, hẹn giờ gửi hoặc cho khách quét QR ký trực tiếp tại quầy.', outcome: 'Đã gửi ký', tone: 'ok' as const },
      { name: 'Niêm phong & thu cọc', body: 'Khóa bản PDF bằng mã SHA-256, hiện VietQR thu cọc và lưu kho theo quý.', outcome: 'Hoàn tất', tone: 'ok' as const },
    ],
  },
  groups: {
    title: 'Trọn luồng ký hợp đồng cho SME Việt Nam',
    lead: 'Từ soạn thảo, gửi ký qua Zalo và QR tại quầy đến thu cọc VietQR, lưu kho kế toán và nhắc gia hạn.',
    items: [
      {
        id: 'mau-tai-lieu-va-soan-thao',
        title: 'Mẫu hợp đồng SME & sổ số gọn gàng',
        lead: 'Chọn từ 10 mẫu hợp đồng phổ biến, lưu hợp đồng đã gửi thành mẫu và cấp số tự động.',
        points: [
          'Tạo nhanh bộ nhiều tệp, nghiệm thu, thanh lý và tự điền MST từ Ludy CRM',
          'Sổ số hợp đồng tự gợi ý số kế tiếp, báo trùng số và xuất CSV cho kế toán',
        ],
      },
      {
        id: 'chuyen-tu-quy-trinh-ludy',
        title: 'Bảng giá VAT, thu cọc VietQR & Kế toán',
        lead: 'Tính sẵn thuế VAT ngay trên hợp đồng, hiện VietQR thu cọc sau ký và nối Ludy Finance.',
        points: [
          'Tạo VietQR động cho 36 ngân hàng theo từng đợt cọc và tự nhắc khi quá hạn',
          'Lập nháp hóa đơn Ludy Finance một chạm, mở dự án và tổng hợp hồ sơ theo quý',
        ],
      },
      {
        id: 'ky-qua-zalo-truc-tiep-va-tai-quay',
        title: 'Gửi ký qua Zalo, hẹn giờ & QR tại quầy',
        lead: 'Khách mở link Zalo hoặc quét mã QR là ký ngay trên điện thoại, có bảo vệ mã PIN.',
        points: [
          'Hẹn giờ gửi theo giờ hành chính Việt Nam, đổi lịch hoặc gửi bù nhanh theo nhóm',
          'Báo ngay khi khách đã xem, nhắc ký qua Zalo 1 chạm và gia hạn link sắp hết hạn',
        ],
      },
      {
        id: 'niem-phong-kyc-va-xac-minh',
        title: 'Niêm phong bản gốc, kiểm tra QR & Lưu kho',
        lead: 'Mỗi hợp đồng ký xong đều niêm phong SHA-256, quét QR xác minh không cần đăng nhập.',
        points: [
          'Lưu được cả hợp đồng ký giấy vào Kho, xếp gọn theo thư mục quý Q1 đến Q4',
          'Xử lý nền ảnh chữ ký sạch sẽ, đóng dấu đỏ, chụp CCCD và in phiếu xác minh',
        ],
      },
      {
        id: 'theo-doi-gia-han-va-vy',
        title: 'Nhắc gia hạn, so sánh bản sửa & báo cáo',
        lead: 'Không bỏ lỡ hợp đồng sắp hết hạn, lọc nhanh hồ sơ kẹt quá 48 giờ và xem tiến độ từng bạn.',
        points: [
          'So sánh bản cũ và bản mới về giá trị, ngày hiệu lực, cọc trước khi ký phụ lục',
          'Theo dõi hợp đồng bị từ chối hoặc hết hạn để liên hệ lại kịp thời',
        ],
      },
      {
        id: 'tich-hop-webhook-mcp-va-api',
        title: 'Kết nối Webhook, MCP & REST API',
        lead: 'Nối Ludy eSign vào phần mềm ERP hoặc hệ thống nội bộ với phân quyền chặt theo tổ chức.',
        points: [
          'Webhook HTTPS có chữ ký HMAC bảo mật, không gửi kèm tệp PDF hay hồ sơ nhân sự',
          'Hỗ trợ REST API tải bản niêm phong, tạo nháp chờ duyệt và công cụ MCP chỉ đọc',
        ],
      },
    ],
  },
  soon: {
    title: 'Đang chờ mở kết nối đối tác',
    lead: 'Các tích hợp chữ ký số công cộng và hợp đồng lao động điện tử đang chờ hoàn tất thủ tục đối tác.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Chữ ký số công cộng VNPT, Viettel, MISA (PAdES-LTV)', body: 'Bản thử PAdES-LTV đã sẵn sàng; kết nối CA trực tiếp chờ đối tác cấp quyền.' },
      { title: 'Hợp đồng lao động điện tử (NĐ 337/2025) & VNeID', body: 'Hồ sơ nhân sự đã phân quyền kín; kết nối Bộ Nội vụ và VNeID chờ hướng dẫn pháp lý.' },
    ],
  },
  coworker: {
    title: `${N.gm} hỗ trợ rà hợp đồng thế nào`,
    lead: `${N.gm} rà rủi ro điều khoản và soạn sẵn tin nhắn trong hạn mức AI; mọi thao tác gửi đều do bạn duyệt. Tắt AI vẫn dùng đủ tính năng.`,
    doesTitle: `${N.gm} làm`,
    does: [
      'Rà điều khoản rủi ro, kiểm tra sai lệch tổng tiền và tóm tắt hồ sơ đối tác',
      'Gợi ý khung giờ gửi phù hợp và soạn sẵn lời mời, tin nhắc ký hay bàn giao Zalo',
      'Gợi ý vị trí đặt ô ký và tạo sẵn nháp đầu việc theo dõi nghĩa vụ sau ký',
    ],
    doesNotTitle: `${N.gm} không làm`,
    doesNot: [
      'Không tự gửi hợp đồng hay tin nhắc, không tự hẹn gửi hay tự duyệt thay người',
      'Không tự thêm ô ký, sửa công thức tính tiền, tài khoản VietQR hay tệp đã niêm phong',
      'Không chạy AI trên trang ký công khai, không đọc hồ sơ mật và không thay luật sư',
    ],
  },
  audience: {
    title: 'Ai dùng Ludy eSign hằng ngày',
    lead: 'Giao diện gọn gàng cho doanh nghiệp nhỏ, đội kinh doanh, kế toán và cả nhóm tự cài đặt.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ & hộ kinh doanh', body: 'Dùng sẵn 10 mẫu hợp đồng, in mã QR đặt tại quầy để khách ký và chuyển cọc VietQR ngay.' },
      { title: 'Bán hàng, dự án, kế toán & nhân sự', body: 'Xem tiến độ ký theo nhân viên, gộp nhiều đợt cọc thành một hóa đơn và giữ kín hồ sơ nhân sự.' },
      { title: 'Đội kỹ thuật & tổ chức tự cài đặt', body: 'Mã nguồn mở AGPL-3.0 chạy bằng Docker Compose, sẵn Webhook, MCP và REST API.' },
    ],
  },
  faq: {
    title: 'Giải đáp về Ludy eSign',
    items: [
      {
        q: 'Chữ ký trên Ludy eSign có giá trị pháp lý thế nào?',
        a: 'Chữ ký điện tử gắn mã SHA-256, quét QR xác minh công khai theo Luật 20/2023/QH15. Ludy không phải CA/CeCA; CA công cộng chờ duyệt đối tác.',
      },
      {
        q: 'Khách ký qua Zalo hoặc mã QR có cần tạo tài khoản không?',
        a: 'Không. Khách mở link Zalo hay quét QR là đọc tóm tắt ngắn, chọn tiếng Việt hoặc Anh, xem lại toàn bộ hợp đồng rồi ký ngay trên điện thoại.',
      },
      {
        q: 'Tắt AI thì các tính năng ký hợp đồng có chạy đủ không?',
        a: 'Có. Toàn bộ luồng soạn mẫu, hẹn giờ gửi, xem PDF nhiều trang, duyệt theo hạn mức tiền và xuất bộ hồ sơ bàn giao .zip đều chạy bình thường.',
      },
      {
        q: 'VietQR sau khi ký có giữ tiền hộ hay chặn việc ký không?',
        a: 'Không. Mã VietQR chỉ hiện sau khi khách ký xong và tiền về thẳng tài khoản công ty bạn, kèm nhắc thu cọc quá hạn nếu cần.',
      },
    ],
  },
  cta: {
    title: 'Ký hợp đồng nhanh và nhận cọc gọn hơn với Ludy eSign',
    body: 'Dùng thử Ludy Cloud miễn phí trong 1 phút, hoặc tự cài mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Bản thử Ludy eSign: ký, dấu đỏ, QR CCCD & rà điều khoản',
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
      title: 'Chuyển Word sang PDF A4, Mẫu sẵn & Xem thử',
      sub: 'Chọn từ 10 mẫu SME hoặc tải PDF, Word, kéo thả ô ký và xem thử đúng góc nhìn người ký trước khi gửi.',
      docxCode: '.docx',
      pdfCode: 'PDF A4',
      vatCode: 'VAT 10%',
      sigBadge: 'Chữ ký',
      stampBadge: 'Dấu đỏ',
      starterKinds: ['NDA 2 chiều', 'Dịch vụ', 'Thuê nhà', 'Nghiệm thu', 'Thanh lý', 'CTV'],
    },
    handoffs: {
      title: 'Zalo OA & VietQR 36 ngân hàng',
      sub: 'Gửi link ký qua Zalo, nhắc ký một chạm và thu cọc VietQR tự khớp 36 ngân hàng ngay sau khi ký.',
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
      title: 'Bảng QR đặt tại quầy & Ký trên điện thoại',
      sub: 'In bảng QR đặt tại quầy, khách quét ký mượt trên điện thoại mà không cần tải app hay tạo tài khoản.',
      qrBadge: 'Quét QR',
      qrUrl: 'qr.ludy.vn/quay',
      cccdLabel: 'CCCD',
      cccdMask: '********4821',
      gpsBadge: 'Đã xoá GPS',
    },
    sealing: {
      title: 'Niêm phong bản gốc, Phiếu xác minh & Kho lưu trữ',
      sub: 'Niêm phong SHA-256 kèm mã QR kiểm tra công khai, lưu kho theo quý và xuất trọn bộ ZIP cho kế toán.',
      badge: 'Hash Anchor',
      certCode: 'CS-7F3A-91C2',
      nodes: ['Đã ký', 'Thư mục Q1-Q4', 'Biên bản A4'],
    },
    obligationsAndPlaybook: {
      title: 'Lịch gia hạn, so sánh bản sửa & rà điều khoản',
      sub: `Theo dõi hạn gia hạn, so sánh bản cũ và bản mới rồi cùng ${N.gm} rà điều khoản trước khi ký phụ lục.`,
      milestones: ['So sánh cũ-mới', 'Nhắc cọc & >48h', 'Phụ lục 1 chạm'],
      diffOld: 'Phạt 12%',
      diffNew: 'Phạt ≤ 8%',
      lineageCode: '2026 -> 2027',
    },
    integrations: {
      title: 'Webhook, REST API & MCP',
      sub: 'Nối ERP và công cụ ngoài qua Webhook bảo mật, REST API và MCP tách biệt từng tổ chức.',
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
    lead: 'Đối chiếu những điểm doanh nghiệp nhỏ tại Việt Nam quan tâm nhất.',
    caption: '9 tiêu chí: Ludy eSign, Documenso, DocuSign & MISA AMIS WeSign.',
    capabilityLabel: 'Tiêu chí',
    vendors: [
      { key: 'ludy', name: 'Ludy eSign', tag: 'AGPL tự cài đặt' },
      { key: 'documenso', name: 'Documenso', tag: 'AGPL + Cloud' },
      { key: 'docusign', name: 'DocuSign', tag: 'SaaS toàn cầu' },
      { key: 'misa', name: 'MISA AMIS WeSign', tag: 'SaaS VN + CA' },
    ],
    rows: [
      {
        id: 'self-host-licensing',
        label: 'Tự cài đặt & thương hiệu riêng',
        values: ['AGPL-3.0, không tính phí ghế, logo riêng', 'Bản CE tự cài; gắn logo trả phí', 'Chỉ SaaS đóng, tính phí theo năm', 'SaaS năm + gói lượt ký & CA'],
      },
      {
        id: 'zalo-qr-handoff',
        label: 'Gửi qua Zalo OA & ký QR tại quầy',
        values: ['Zalo có PIN, in QR tại quầy, tóm tắt gọn', 'Chỉ email và link trực tiếp', 'Email/SMS, không có Zalo OA', 'Email, SMS và Zalo ZNS trả phí'],
      },
      {
        id: 'docx-multi-doc',
        label: 'File Word, mẫu hợp đồng & bảng giá',
        values: ['10 mẫu SME, nhiều tệp, tự kiểm SĐT và MST', 'LibreOffice; chưa gửi lô hay VAT', 'Đủ tính năng ở gói Pro/IAM', 'Word & ký lô; chưa có bảng VAT'],
      },
      {
        id: 'post-sign-vietqr',
        label: 'Thu cọc VietQR & nối kế toán',
        values: ['VietQR từng đợt, nhắc quá hạn, nối hóa đơn', 'Không hỗ trợ thu tiền hay VietQR', 'Thẻ/ACH gói cao, không VietQR', 'Tách riêng sang AMIS Kế toán'],
      },
      {
        id: 'vn-signatures-kyc',
        label: 'Ký nháy, con dấu đỏ & CCCD',
        values: ['Ký nháy mọi trang, dấu đỏ, đối ký & CCCD', 'Ký nháy tay, không kiểm giấy tờ', 'Dấu ở gói cao, không kiểm CCCD', 'Ký nháy, dấu đỏ & eKYC CCCD'],
      },
      {
        id: 'public-ca-decree-337',
        label: 'Chữ ký số công cộng VN (CA)',
        values: ['Bản thử PAdES; CA công cộng sắp mở', 'X.509 chung, không CA Việt Nam', 'CA quốc tế, không Bộ Nội vụ', 'Tích hợp sẵn MISA eSign CA'],
      },
      {
        id: 'ai-coworker-parity',
        label: 'Đồng nghiệp AI & tắt AI',
        values: [`${N.gm} rà điều khoản; tắt AI vẫn dùng đủ`, 'AI giới hạn, chưa có sổ tay VN', 'Iris AI gói IAM, không tắt AI', 'Trình ký mẫu, chưa kèm AI'],
      },
      {
        id: 'renewal-addendum-chain',
        label: 'Nhắc gia hạn, cọc & so sánh bản sửa',
        values: ['Lịch gia hạn, so sánh cũ-mới & phụ lục', 'Hồ sơ rời, không so sánh bản sửa', 'Gia hạn chỉ có ở gói IAM cao cấp', 'Có phụ lục, không so sánh thay đổi'],
      },
      {
        id: 'audit-dossier-zip',
        label: 'Niêm phong, kiểm tra QR & xuất ZIP',
        values: ['Niêm phong SHA-256, quét QR công khai & ZIP', 'Tìm tiêu đề và tải từng PDF lẻ', 'Tìm AI & xuất lô ở gói cao', 'Tra cứu trạng thái trên AMIS'],
      },
    ],
    note: 'Đối chiếu tính năng đang chạy và tài liệu công khai 12/2026; CA nằm ở mục Sắp ra mắt.',
  },
} satisfies AppPageCopy & { fragments: object; comparison: EsignComparisonCopy };

export type EsignCopy = typeof esignVi;
