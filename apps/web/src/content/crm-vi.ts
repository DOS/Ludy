// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy CRM page (/crm). crm-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const crmVi = {
  appName: 'Ludy CRM',
  meta: {
    title: 'Ludy CRM: hộp thư chung, danh bạ khách hàng, phễu bán hàng và lịch hẹn',
    description:
      `Ludy CRM gom tin nhắn khách hàng, bình luận mạng xã hội, hồ sơ liên hệ, công ty, phễu cơ hội và lịch hẹn về một màn hình. ${N.sales} gợi ý câu trả lời, dùng chung danh bạ với Ludy Finance.`,
  },
  ogTitle: 'Tin nhắn, khách hàng và đơn hàng gọn về một mối.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Tin nhắn, khách hàng và đơn hàng gọn về một mối.',
    lead: `Gom hộp thư Zalo OA, bình luận, hồ sơ khách, phễu cơ hội và lịch hẹn về một chỗ. ${N.sales} gợi ý câu trả lời sẵn để bạn xem rồi gửi.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự cài bản mã nguồn mở AGPL-3.0.',
  },
  how: {
    title: 'Khép vòng từ lúc khách nhắn đến khi xuất hóa đơn',
    lead: 'Mở lên là đội bán hàng dùng ngay, tắt AI vẫn vận hành trơn tru.',
    steps: [
      { name: 'Tiếp nhận tin', body: `${N.sales} gom tin nhắn Zalo OA và bình luận về chung hàng đợi, gợi ý sẵn câu trả lời.`, outcome: 'Không sót khách', tone: 'accent' as Tone },
      { name: 'Gắn hồ sơ', body: 'Nối cuộc trò chuyện vào hồ sơ khách hàng dùng chung với bộ phận kế toán.', outcome: 'Đủ lịch sử', tone: 'neutral' as Tone },
      { name: 'Theo sát cơ hội', body: 'Gửi link cho khách tự chọn giờ hẹn, kéo thẻ qua Báo giá và Thương lượng.', outcome: 'Rõ từng đơn', tone: 'neutral' as Tone },
      { name: 'Chốt & lên đơn', body: 'Kéo sang Thắng là thông tin khách chảy thẳng sang Ludy Finance để xuất hóa đơn.', outcome: 'Chốt đơn gọn', tone: 'ok' as Tone },
    ],
  },
  groups: {
    title: 'Đủ đồ nghề cho đội bán hàng và chăm sóc khách',
    lead: 'Ba mảng dùng hằng ngày, nối thẳng sang kế toán mà không phải nhập lại thông tin khách.',
    items: [
      {
        id: 'hop-thu',
        title: 'Hộp thư chung & bình luận mạng xã hội',
        lead: 'Cả đội cùng trực khách trên một màn hình, biết rõ ai đang trả lời để không trùng, không sót.',
        points: [
          'Lọc nhanh Mới, Đang chờ, Đã xong; phân công người phụ trách và hiện báo hiệu khi đồng nghiệp đang gõ',
          'Gắn hội thoại và bình luận vào đúng hồ sơ khách, phân quyền kín cho các tin nhắn riêng theo vai trò',
        ],
      },
      {
        id: 'khach-hang',
        title: 'Danh bạ khách hàng & phễu cơ hội',
        lead: 'Dùng chung danh bạ với Ludy Finance và theo dõi tổng tiền từng chặng bán hàng.',
        points: [
          'Khách chốt trên CRM đồng bộ thẳng sang đối tác xuất hóa đơn ở Ludy Finance, khỏi gõ lại MST',
          'Nhập danh sách từ Excel/CSV có báo lỗi trước khi lưu; nhìn rõ doanh số dự kiến từng giai đoạn',
        ],
      },
      {
        id: 'lich-hen',
        title: 'Trang khách tự đặt lịch hẹn',
        lead: 'Gửi một đường link để khách tự chọn khung giờ trống, không cần đăng ký tài khoản.',
        points: [
          'Đồng bộ hai chiều Google Calendar, tự né giờ bận của bạn và các ngày lễ tại Việt Nam',
          'Tự gửi email xác nhận, nhắc hẹn trước 24 giờ và 1 giờ, lưu thẳng vào lịch sử làm việc của khách',
        ],
      },
    ],
  },
  soon: {
    title: 'Đang mở rộng thêm kênh',
    lead: 'Thêm các kênh chat và email khách hàng vào chung một hộp thư.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Facebook & Instagram trong Hộp thư', body: 'Gom tin nhắn trực tiếp và bình luận về cùng hàng đợi xử lý với Zalo OA.' },
      { title: 'Email khách hàng trong Hộp thư', body: 'Đọc và trả lời email ngay cạnh lịch sử đơn hàng và công nợ của khách.' },
    ],
  },
  coworker: {
    title: `${N.sales} hỗ trợ đội bán hàng thế nào`,
    lead: `${N.sales} phụ trách Hộp thư chung, bình luận và CRM dưới sự điều phối của ${N.gm}. Tắt AI vẫn dùng trọn mọi tính năng.`,
    doesTitle: `${N.sales} làm`,
    does: [
      `Nhận ra khách đang hỏi giá, đặt lịch hay cần hỗ trợ rồi gợi ý sẵn câu trả lời cho nhân viên`,
      `Gợi ý khung giờ còn trống trên lịch hẹn và tóm tắt nhanh lịch sử trao đổi của khách`,
    ],
    doesNotTitle: `${N.sales} không làm`,
    doesNot: [
      'Không tự gửi tin nhắn, tự trả lời bình luận hay tự chốt lịch hẹn khi bạn chưa duyệt',
      'Không tự sửa hồ sơ khách hàng, giá trị cơ hội hay thông tin xuất hóa đơn',
    ],
  },
  audience: {
    title: 'Phù hợp với những đội ngũ nào',
    lead: 'Gọn nhẹ cho chủ doanh nghiệp nhỏ và đội kinh doanh SME muốn bỏ bớt file Excel rời rạc.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ', body: 'Gom tin nhắn, danh sách khách và tiến độ báo giá về một nơi thay vì mở nhiều ứng dụng chat.' },
      { title: 'Đội bán hàng & kế toán', body: 'Dùng chung danh bạ với Ludy Finance, chốt đơn xong là kế toán có sẵn thông tin xuất hóa đơn.' },
      { title: 'Đội ngũ tự cài đặt', body: 'Mã nguồn mở AGPL-3.0, chạy gọn bằng Docker Compose và giữ trọn danh sách khách trên máy chủ riêng.' },
    ],
  },
  faq: {
    title: 'Câu hỏi thường gặp về Ludy CRM',
    items: [
      { q: 'Ludy Engage cũ đã chuyển đi đâu?', a: 'Ludy Engage tách thành hai ứng dụng rõ việc hơn: Ludy CRM (/crm) lo hộp thư, khách hàng, phễu bán hàng và lịch hẹn; Ludy Marketing (/marketing) lo đăng bài, quảng cáo và email.' },
      { q: 'Hộp thư hiện hỗ trợ kênh nào?', a: 'Hiện đã chạy Zalo OA. Facebook, Instagram và email khách hàng sẽ lần lượt mở tiếp trong cùng hộp thư.' },
      { q: 'AI có tự nhắn tin trả lời khách không?', a: `Không. ${N.sales} chỉ gợi ý câu trả lời để nhân viên xem lại và bấm gửi. Tắt AI thì hộp thư và CRM vẫn chạy đầy đủ.` },
      { q: 'Danh bạ khách có nối sang kế toán không?', a: 'Có. Liên hệ và công ty dùng chung trực tiếp với Ludy Finance nên không phải nhập hai lần.' },
    ],
  },
  cta: {
    title: 'Dùng thử Ludy CRM cho đội bán hàng ngay hôm nay',
    body: 'Mở tài khoản Ludy Cloud miễn phí trong 1 phút, hoặc tự cài mã nguồn mở bằng Docker Compose.',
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
        draftLabel: `Gợi ý từ ${N.sales}`,
        sentLabel: 'Đã duyệt và gửi qua Zalo OA',
        intentBadge: 'Hỏi báo giá',
        draftReply: 'Giá sỉ ST25 đơn 10 tấn là 25.000 đ/kg (250 tr), giao 48 giờ.',
        guardNote: 'Chỉ gửi khi bạn bấm duyệt',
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
        syncHint: 'Chốt xong đồng bộ sang Ludy Finance',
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
      syncTo: 'Hóa đơn Ludy Finance',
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
