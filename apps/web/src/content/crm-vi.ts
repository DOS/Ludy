// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy CRM page (/crm). crm-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const crmVi = {
  appName: 'Ludy CRM',
  meta: {
    title: 'Ludy CRM: hộp thư chung, khách hàng, phễu cơ hội và lịch hẹn',
    description:
      `Ludy CRM gom hộp thư khách hàng, bình luận mạng xã hội, hồ sơ liên hệ, công ty, phễu cơ hội và trang đặt lịch hẹn về một nơi. ${N.sales} gợi ý trả lời, dùng chung danh bạ với kế toán.`,
  },
  ogTitle: 'Hộp thư chung, khách hàng và phễu bán hàng.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Hộp thư chung, khách hàng và phễu bán hàng.',
    lead: `Gom tin nhắn, bình luận, hồ sơ khách hàng, cơ hội và lịch hẹn về một chỗ. ${N.sales} soạn sẵn nháp trả lời, bạn duyệt.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự host AGPL-3.0 miễn phí.',
  },
  how: {
    title: 'Từ tin nhắn đầu tiên đến đơn chốt',
    lead: 'Chạy ngay với bộ mặc định cho SME, kể cả khi tắt AI.',
    steps: [
      { name: 'Nhận tin', body: `${N.sales} gom tin nhắn Zalo OA và bình luận mạng xã hội, soạn sẵn nháp trả lời.`, outcome: 'Hộp thư chung', tone: 'accent' as Tone },
      { name: 'Lưu hồ sơ', body: 'Gắn hội thoại với liên hệ và công ty dùng chung dữ liệu kế toán.', outcome: 'Hồ sơ 360', tone: 'neutral' as Tone },
      { name: 'Mở cơ hội', body: 'Gửi trang khách tự đặt lịch và kéo thẻ qua Báo giá, Thương lượng.', outcome: 'Phễu rõ ràng', tone: 'neutral' as Tone },
      { name: 'Chốt đơn', body: 'Chuyển cơ hội sang Thắng và đồng bộ thẳng sang Ludy Tài chính để xuất hóa đơn.', outcome: 'Đã chốt đơn', tone: 'ok' as Tone },
    ],
  },
  groups: {
    title: 'Việc Ludy CRM làm hôm nay',
    lead: 'Ba mảng cốt lõi cho đội bán hàng và chăm sóc khách hàng trên cùng một dữ liệu.',
    items: [
      {
        id: 'hop-thu',
        title: 'Hộp thư chung & bình luận MXH',
        lead: 'Cả đội trả lời khách trên một màn hình, không trùng, không sót.',
        points: [
          'Phân loại Mới, Đang chờ, Đã xong; giao việc và báo khi đồng nghiệp đang gõ',
          'Gắn hội thoại và bình luận vào hồ sơ CRM, giữ kín quyền đọc tin riêng theo vai trò',
        ],
      },
      {
        id: 'khach-hang',
        title: 'Hồ sơ khách hàng & phễu cơ hội',
        lead: 'Danh bạ dùng chung Ludy Tài chính và bảng cơ hội theo từng giai đoạn.',
        points: [
          'Khách CRM đồng bộ thẳng sang đối tác xuất hóa đơn ở Ludy Tài chính',
          'Nhập Excel/CSV có xem trước lỗi; theo dõi tổng tiền từng giai đoạn',
        ],
      },
      {
        id: 'lich-hen',
        title: 'Trang đặt lịch hẹn tự động',
        lead: 'Khách tự chọn giờ rảnh theo múi giờ, không cần tài khoản.',
        points: [
          'Đồng bộ hai chiều Google Calendar, tự tránh giờ bận và ngày lễ VN',
          'Tự gửi email xác nhận, nhắc hẹn 24h và 1h, lưu vào lịch sử khách hàng',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Mở rộng thêm kênh giao tiếp trực tiếp vào cùng hộp thư.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Facebook & Instagram trong Hộp thư', body: 'Gom tin nhắn trực tiếp và bình luận về cùng một hàng đợi xử lý.' },
      { title: 'Email khách hàng trong Hộp thư', body: 'Nhận và trả lời email ngay cạnh lịch sử cơ hội và công nợ CRM.' },
    ],
  },
  coworker: {
    title: `${N.sales} làm gì trong Ludy CRM`,
    lead: `${N.sales} phụ trách Hộp thư chung, bình luận và CRM dưới sự điều phối của ${N.gm}. Tắt AI vẫn chạy đủ.`,
    doesTitle: 'Làm',
    does: [
      `${N.sales} nhận diện ý định khách hàng (hỏi giá, đặt lịch, hỗ trợ) và soạn sẵn nháp trả lời`,
      `${N.sales} gợi ý khung giờ trống trên lịch hẹn và tóm tắt lịch sử tương tác trong hồ sơ khách`,
    ],
    doesNotTitle: 'Không làm',
    doesNot: [
      'Không tự gửi tin nhắn, tự trả lời bình luận hay tự chốt lịch hẹn khi chưa có người duyệt',
      'Không tự sửa dữ liệu khách hàng, giá trị cơ hội hay thông tin xuất hóa đơn',
    ],
  },
  audience: {
    title: 'Dành cho ai',
    lead: 'Gọn nhẹ cho đội bán hàng và chăm sóc khách hàng SME.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ', body: 'Thay bảng tính rời rạc và nhiều ứng dụng chat bằng một luồng làm việc duy nhất.' },
      { title: 'Đội bán hàng & kế toán', body: 'Khách hàng CRM dùng chung với Ludy Tài chính, chốt đơn là xuất hóa đơn ngay.' },
      { title: 'Đội tự cài đặt', body: 'Mã nguồn mở AGPL-3.0, triển khai bằng Docker Compose và giữ trọn dữ liệu.' },
    ],
  },
  faq: {
    title: 'Câu hỏi thường gặp',
    items: [
      { q: 'Ludy Engage cũ đã chuyển đi đâu?', a: 'Ludy Engage tách thành hai ứng dụng chuyên sâu: Ludy CRM (/crm) cho hộp thư, khách hàng, phễu cơ hội và lịch hẹn; Ludy Marketing (/marketing) cho đăng bài, quảng cáo và Email Marketing.' },
      { q: 'Hộp thư hỗ trợ kênh nào?', a: 'Hiện hỗ trợ Zalo OA. Facebook, Instagram và email khách hàng sẽ mở tiếp.' },
      { q: 'AI có tự gửi tin nhắn cho khách không?', a: `Không. ${N.sales} chỉ soạn nháp để bạn xem và duyệt gửi. Tắt AI vẫn chạy đủ tính năng lõi.` },
      { q: 'Danh bạ có đồng bộ kế toán không?', a: 'Có. Liên hệ và công ty dùng chung trực tiếp với Ludy Tài chính.' },
    ],
  },
  cta: {
    title: 'Bắt đầu với Ludy CRM trong 1 phút',
    body: 'Dùng thử miễn phí trên Ludy Cloud hoặc tự host mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    hero: {
      label: 'Trải nghiệm Ludy CRM: hộp thư AI và phễu cơ hội bán hàng',
      subtitle: 'Hộp thư · Khách hàng · Phễu cơ hội',
      tablistLabel: 'Chọn màn hình trải nghiệm CRM',
      liveHint: 'Bấm thử nút duyệt',
      resetLabel: 'Thử lại',
      tabs: [
        { id: 'inbox' as const, label: 'Hộp thư & AI' },
        { id: 'pipeline' as const, label: 'Phễu CRM' },
      ],
      inbox: {
        customer: 'Nhà hàng Sen Vàng',
        incoming: 'Báo giá giúp mình 10 tấn ST25 giao tuần này nhé.',
        draftLabel: `Nháp từ ${N.sales}`,
        sentLabel: 'Đã duyệt và gửi qua Zalo OA',
        intentBadge: 'Hỏi báo giá',
        draftReply: 'Giá sỉ ST25 đơn 10 tấn là 25.000 đ/kg (250 tr), giao 48 giờ.',
        guardNote: 'AI soạn nháp, bạn duyệt gửi',
        approveCta: 'Duyệt & gửi',
      },
      pipeline: {
        kpiOpenLabel: 'Phễu mở',
        kpiOpenBefore: '910 tr ₫',
        kpiOpenAfter: '430 tr ₫',
        kpiOpenDeltaBefore: '5 cơ hội',
        kpiOpenDeltaAfter: '4 cơ hội',
        kpiWonLabel: 'Chốt 30 ngày',
        kpiWonBefore: '96 tr ₫',
        kpiWonAfter: '576 tr ₫',
        kpiWonDeltaBefore: '+6%',
        kpiWonDeltaAfter: '+480 tr',
        kpiReplyLabel: 'Phản hồi',
        kpiReplyValue: '4 phút',
        funnelTitle: 'Phễu bán hàng',
        funnelSub: 'Q4/2026',
        funnelAria: 'Biểu đồ phễu chuyển đổi bán hàng',
        stageLabels: ['Khách mới', 'Đã liên hệ', 'Báo giá', 'Thương lượng', 'Thắng'],
        cardHeading: 'Cơ hội sắp chốt',
        stageBefore: 'Thương lượng',
        stageAfter: 'Thắng',
        dealTitle: 'Hợp đồng quý IV',
        dealParty: 'Công ty Thực phẩm An Phát',
        dealAmount: '480 tr ₫',
        syncHint: 'Chốt xong đồng bộ sang Ludy Tài chính',
        syncDone: 'Đã cập nhật doanh số và đồng bộ kế toán',
        moveCta: 'Chuyển sang Thắng',
      },
    },
    inbox: {
      label: 'Hộp thư chung',
      tabs: ['Mới', 'Đang chờ', 'Đã xong'],
      channel: 'Zalo OA',
      intentLabel: 'Gợi ý',
      draftPreview: 'Giá ST25 đơn 10 tấn: 25.000 đ/kg, giao 48h.',
      crmContext: '3 đơn · Công nợ 0 ₫',
      syncedBadge: 'Đồng bộ Kế toán',
      rows: [
        { who: 'Nhà hàng Sen Vàng', preview: 'Hỏi giá gạo ST25, 10 tấn', state: 'Mới', tone: 'accent' as Tone, intent: 'Hỏi báo giá' },
        { who: 'Cửa hàng Bình An', preview: 'Hẹn xem mẫu kho thứ 5?', state: 'Đang chờ', tone: 'neutral' as Tone, intent: 'Đặt lịch' },
        { who: 'Đại lý Phương Nam', preview: 'Cảm ơn, đã nhận đủ hàng', state: 'Đã xong', tone: 'ok' as Tone, intent: '' },
      ],
    },
    board: {
      label: 'Phễu cơ hội của Gạo Sạch Mekong',
      title: 'Phễu cơ hội bán hàng',
      totalBadge: '5 đang mở',
      barLabel: 'Tổng giá trị phễu',
      totalValue: '910.000.000 ₫',
      legend: ['Mới · 18 tr', 'Báo giá · 120 tr', 'Thương lượng · 480 tr', 'Thắng · 96 tr'],
      stages: [
        { name: 'Báo giá', tone: 'accent' as Tone, sum: '120 tr', deal: { title: 'Gạo sỉ vụ đông', party: 'Cửa hàng Hoa Mai', amount: '120 tr ₫', tag: '60%' } },
        { name: 'Thương lượng', tone: 'warn' as Tone, sum: '480 tr', deal: { title: 'Cung ứng quý IV', party: 'Công ty Thực phẩm An Phát', amount: '480 tr ₫', tag: '85%' } },
        { name: 'Thắng', tone: 'ok' as Tone, sum: '96 tr', deal: { title: 'ST25 đợt T10', party: 'Đại lý Phương Nam', amount: '96 tr ₫', tag: 'Đã chốt' } },
      ],
      syncFrom: 'Đối tác CRM',
      syncTo: 'Hóa đơn Ludy Tài chính',
    },
    booking: {
      label: 'Trang đặt lịch hẹn và đồng bộ Google Calendar',
      title: 'Đặt lịch xem mẫu kho',
      timezone: 'GMT+7',
      badge: 'Tránh giờ bận',
      monthLabel: 'Tháng 11/2026',
      duration: '30 phút',
      weekdays: ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'],
      syncTitle: 'Đồng bộ hai chiều',
      syncStatus: 'Đã nối',
      confirmedParty: 'Cửa hàng Bình An',
      confirmedTime: 'Thứ 5, 12/11 · 10:30',
      reminders: ['Nhắc 24h', 'Nhắc 1h'],
    },
  },
} satisfies AppPageCopy & { fragments: object };

export type CrmCopy = typeof crmVi;
