// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy Engage page (/engage). engage-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { EngagePricingCopy } from '../components/apps/engage-pricing';
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const engageVi = {
  appName: 'Ludy Engage',
  meta: {
    title: 'Ludy Engage: hộp thư, CRM và marketing trong một ứng dụng',
    description:
      'Ludy Engage gom hộp thư khách hàng, CRM (liên hệ, công ty, cơ hội, lịch hẹn), lên lịch bài đăng, quảng cáo và báo cáo về một nơi. Dùng chung danh bạ với kế toán.',
  },
  ogTitle: 'Hộp thư, CRM và marketing trong một ứng dụng.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Hộp thư khách hàng, CRM và marketing trên một dòng chảy.',
    lead: `Gom tin nhắn khách hàng, danh bạ, cơ hội bán hàng, lịch hẹn và bài đăng về một chỗ. ${N.sales} hỗ trợ bán hàng, ${N.marketing} soạn bài, bạn duyệt.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud không cần cài đặt, hoặc tự host mã nguồn mở AGPL-3.0.',
  },
  how: {
    title: 'Từ tin nhắn đầu tiên đến đơn chốt và báo cáo',
    lead: 'Chạy ngay cho đội bán hàng và marketing SME, kể cả khi tắt AI.',
    steps: [
      { name: 'Nhận tin nhắn', body: `Tin nhắn khách đổ về Hộp thư chung. ${N.sales} gợi ý ý định khách và soạn sẵn bản nháp trả lời.`, outcome: 'Có trong Hộp thư', tone: 'accent' },
      { name: 'Lưu khách & hẹn', body: 'Gắn hội thoại với liên hệ, mở cơ hội bán hàng hoặc gửi trang đặt lịch để khách tự chọn giờ trống.', outcome: 'Đồng bộ CRM', tone: 'neutral' },
      { name: 'Chốt cơ hội', body: 'Theo dõi phễu bán hàng theo giai đoạn, kéo thẻ từ Báo giá sang Thương lượng đến khi chốt đơn.', outcome: 'Thắng hoặc Thua', tone: 'ok' },
      { name: 'Đăng bài & đo lường', body: 'Lên lịch bài đa kênh qua bước duyệt rõ ràng, theo dõi chi tiêu quảng cáo và xem báo cáo tổng hợp.', outcome: 'Có số liệu', tone: 'ok' },
    ],
  },
  groups: {
    title: 'Việc Ludy Engage làm hôm nay',
    lead: 'Đủ năm mảng cốt lõi: Hộp thư chung, CRM, Lịch hẹn, Marketing và Báo cáo trên cùng một dữ liệu.',
    items: [
      {
        id: 'hop-thu',
        title: 'Hộp thư chung cho đội chăm sóc khách',
        lead: 'Gom tin nhắn Zalo OA về một chỗ để cả đội phản hồi nhanh, không trả lời trùng và không sót khách.',
        points: [
          'Phân loại Mới, Đang chờ, Đã xong; lọc theo kênh, người phụ trách, ý định khách và tìm không cần dấu',
          'Giao người xử lý, ghi chú nội bộ, câu trả lời lưu sẵn và báo hiệu khi đồng nghiệp đang soạn tin',
          'Gắn hội thoại với hồ sơ liên hệ để xem lịch sử tương tác và giữ kín quyền đọc tin nhắn riêng',
        ],
      },
      {
        id: 'khach-hang',
        title: 'CRM: liên hệ, công ty và phễu cơ hội',
        lead: 'Danh sách khách hàng dùng chung trực tiếp với Ludy Tài chính và bảng cơ hội kéo thả theo giai đoạn.',
        points: [
          'Liên hệ và công ty đồng bộ thẳng với đối tác xuất hóa đơn trong Ludy Tài chính, không phải nhập lại',
          'Nhập nhanh danh bạ từ Excel (.xlsx) hoặc CSV với bước xem trước dòng mới, trùng và lỗi trước khi lưu',
          'Bảng cơ hội theo giai đoạn tùy chỉnh, tổng tiền từng cột, ngày dự kiến chốt và bộ lọc lưu sẵn',
        ],
      },
      {
        id: 'lich-hen',
        title: 'Trang đặt lịch hẹn tự động cho khách',
        lead: 'Khách tự chọn khung giờ rảnh trên trang công khai theo múi giờ của họ, không cần tạo tài khoản.',
        points: [
          'Tạo nhiều loại lịch hẹn cá nhân hoặc nhóm, tự tránh ngày nghỉ lễ Việt Nam và giờ bận của từng người',
          'Đồng bộ hai chiều với Google Calendar: đọc giờ bận (không đọc tiêu đề riêng) và ghi lịch hẹn mới',
          'Gửi email xác nhận, nhắc hẹn trước 24 giờ và 1 giờ; tự lưu lịch sử cuộc hẹn vào hồ sơ khách hàng',
        ],
      },
      {
        id: 'marketing',
        title: 'Marketing: lên lịch bài đăng và theo dõi quảng cáo',
        lead: 'Soạn bài một lần cho nhiều kênh, duyệt trước khi đăng và theo dõi hiệu quả quảng cáo cùng một chỗ.',
        points: [
          'Lên lịch bài cho Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, X và Zalo OA theo lịch tuần',
          'Quy trình duyệt nhiều bước kèm liên kết duyệt nhanh cho khách không cần đăng nhập và báo cáo chia sẻ',
          'Theo dõi chi tiêu, hiển thị và lượt nhấp quảng cáo Facebook, Instagram và đối chiếu với Ludy Tài chính',
        ],
      },
      {
        id: 'bao-cao',
        title: 'Báo cáo tổng hợp theo từng mảng',
        lead: 'Xem nhanh bức tranh hội thoại, phễu bán hàng, bài đăng và quảng cáo trên cùng một màn hình.',
        points: [
          'Báo cáo hội thoại theo trạng thái Mới, Đang chờ, Đã xong và tin chưa đọc để kiểm soát tốc độ phản hồi',
          'Báo cáo bán hàng theo giai đoạn: tổng giá trị cơ hội đang mở, tỷ lệ thắng và doanh số chốt 30 ngày',
          'Báo cáo bài đăng và chi tiêu quảng cáo so sánh kỳ trước, bấm mở thẳng màn hình chi tiết khi cần',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Các kênh hộp thư và công cụ chạy quảng cáo trực tiếp đang được bổ sung.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Facebook và Instagram trong Hộp thư chung', body: 'Gom tin nhắn riêng và bình luận từ Facebook, Instagram về cùng một hộp thư xử lý.' },
      { title: 'Email khách hàng trong Hộp thư chung', body: 'Nhận và trả lời email khách hàng ngay cạnh hội thoại Zalo và lịch sử CRM.' },
      { title: 'Tạo và chạy quảng cáo ngay từ Ludy', body: 'Lập chiến dịch có hạn mức chi tiêu, nút dừng khẩn và mọi khoản chi đều qua bạn duyệt.' },
    ],
  },
  coworker: {
    title: `${N.sales} và ${N.marketing} làm gì trong Ludy Engage`,
    lead: `${N.sales} phụ trách Hộp thư và CRM, ${N.marketing} phụ trách Marketing dưới sự điều phối của ${N.gm}. Mọi tính năng cốt lõi vẫn chạy đủ khi tắt AI.`,
    doesTitle: 'Làm',
    does: [
      `${N.sales} gợi ý ý định khách, khớp liên hệ và soạn sẵn bản nháp trả lời trong Hộp thư`,
      `${N.sales} gợi ý khung giờ trống thật và soạn tin mời đặt lịch khi khách hỏi hẹn`,
      `${N.marketing} soạn nháp bài đăng, gợi ý hashtag, ý tưởng nội dung và tóm tắt kết quả kỳ`,
    ],
    doesNotTitle: 'Không làm',
    doesNot: [
      'Không tự gửi tin nhắn cho khách, không tự đặt lịch và không tự gửi email',
      'Không tự đăng bài lên bất kỳ kênh nào trước khi có người duyệt',
      'Không tự chạy quảng cáo, không tiêu tiền và không tự sửa dữ liệu CRM',
    ],
  },
  pricing: {
    id: 'bang-gia',
    title: 'Phí quản lý quảng cáo minh bạch',
    lead: 'Biết rõ chi phí quản lý quảng cáo trên Ludy Cloud trước khi kết nối tài khoản, hoặc tự host 0 VND mãi mãi.',
    cloud: {
      name: 'Ludy Cloud (Ludy Engage Ads)',
      badge: 'Khuyên dùng',
      price: '0 VND đến 5 triệu/tháng',
      body: 'Miễn phí 5.000.000 VND chi tiêu quảng cáo đầu tiên mỗi tháng do Ludy khởi chạy, 3% phần vượt và trần tối đa 5.000.000 VND/tháng.',
      tiers: [
        { label: '5.000.000 VND đầu/tháng', value: '0 VND' },
        { label: 'Phần vượt 5.000.000 VND', value: '3%' },
        { label: 'Trần tối đa/tổ chức', value: '5.000.000 VND/tháng' },
      ],
      items: [
        'Chỉ tính chiến dịch khởi chạy qua Ludy; chiến dịch tạo ngoài Ludy không tính phí',
        `Đã gồm AI quảng cáo cùng ${N.marketing} (gợi ý nội dung, lập kế hoạch, cảnh báo bất thường) trong định mức dùng hợp lý hằng tháng`,
        'Mọi khoản chi quảng cáo đều do bạn duyệt trước khi chạy; đối soát và thu phí cuối tháng sau khi nền tảng quyết toán',
      ],
      cta: 'Dùng thử miễn phí',
    },
    selfHost: {
      name: 'Tự host (AGPL-3.0)',
      tag: 'AGPL-3.0',
      price: '0 VND mãi mãi',
      body: 'Không thu phí quản lý quảng cáo ở mọi mức chi tiêu trên máy chủ của bạn.',
      items: [
        '0 VND phí quản lý quảng cáo trọn đời, không giới hạn ngân sách chạy qua Ludy',
        `Tự dùng khóa AI của riêng bạn cho ${N.marketing}, hoặc dùng đầy đủ tính năng lõi khi tắt AI`,
        'Toàn quyền sở hữu dữ liệu khách hàng và chiến dịch trên hạ tầng riêng bằng Docker Compose',
      ],
      cta: 'Xem cách tự host',
    },
    pilotNote:
      'Ghi chú giai đoạn thử nghiệm: hệ thống thu phí tự động hiện chưa bật. Phí quản lý quảng cáo dự kiến áp dụng trên Ludy Cloud (DOS.Me) sau khi hoàn tất phê duyệt pháp lý và thuế.',
  },
  audience: {
    title: 'Ludy Engage dành cho ai',
    lead: 'Gọn nhẹ cho đội bán hàng, chăm sóc khách hàng và marketing tại SME.',
    items: [
      {
        title: 'Chủ doanh nghiệp nhỏ',
        body: 'Gom tin nhắn khách, danh bạ, lịch hẹn và bài đăng vào một nơi thay cho bảng tính và nhiều công cụ rời rạc.',
      },
      {
        title: 'Đội bán hàng và kế toán',
        body: 'Khách hàng trong CRM chính là đối tác xuất hóa đơn ở Ludy Tài chính, chốt đơn là có đủ dữ liệu lập hóa đơn.',
      },
      {
        title: 'Đội tự cài đặt',
        body: 'Mã nguồn mở AGPL-3.0, chạy trên máy chủ riêng và giữ toàn bộ dữ liệu khách hàng thuộc về bạn.',
      },
    ],
  },
  faq: {
    title: 'Câu hỏi về Ludy Engage',
    items: [
      {
        q: 'Ludy CRM đã đi đâu?',
        a: 'Ludy CRM đã gộp vào Ludy Engage. Liên hệ, công ty, cơ hội và lịch hẹn nằm trọn trong nhóm CRM của ứng dụng này.',
      },
      {
        q: 'Hộp thư chung hỗ trợ những kênh nào?',
        a: 'Hiện hỗ trợ tin nhắn Zalo OA trong hộp thư chung. Các kênh Facebook, Instagram và email khách hàng sẽ sớm mở tiếp.',
      },
      {
        q: 'AI có tự trả lời khách hay tự đăng bài không?',
        a: `Không. ${N.sales} và ${N.marketing} chỉ soạn bản nháp để bạn xem, sửa và bấm duyệt. Phần cốt lõi vẫn chạy bình thường khi tắt AI.`,
      },
      {
        q: 'Có tạo chiến dịch quảng cáo ngay trên Ludy chưa?',
        a: 'Hiện Ludy giúp bạn theo dõi chi tiêu và kết quả quảng cáo Facebook, Instagram. Tính năng tạo chiến dịch có hạn mức chi tiêu đang sắp ra mắt.',
      },
      {
        q: 'Danh bạ khách hàng có đồng bộ với Ludy Tài chính không?',
        a: 'Có. Liên hệ và công ty dùng chung một danh bạ với Ludy Tài chính nên không cần nhập lại thông tin khi xuất hóa đơn.',
      },
      {
        q: 'Phí quản lý quảng cáo trên Ludy Engage được tính thế nào?',
        a: 'Trên Ludy Cloud: 0 VND cho 5.000.000 VND chi tiêu đầu/tháng do Ludy khởi chạy, 3% phần vượt và trần 5.000.000 VND/tháng (chiến dịch ngoài không tính). Tự host AGPL-3.0 luôn 0 VND.',
      },
    ],
  },
  cta: {
    title: 'Kết nối hộp thư và chăm sóc khách hàng trên Ludy Engage',
    body: 'Tạo tài khoản Ludy Cloud dùng thử miễn phí trong 1 phút, hoặc tự host mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    menu: {
      label: 'Tổng quan Ludy Engage: phễu bán hàng, hộp thư và bốn nhóm chức năng',
      groups: [
        { name: 'Hộp thư', items: ['Hội thoại'] },
        { name: 'CRM', items: ['Người liên hệ', 'Công ty', 'Cơ hội', 'Lịch hẹn'] },
        { name: 'Marketing', items: ['Bài đăng', 'Quảng cáo'] },
        { name: 'Báo cáo', items: ['Báo cáo'] },
      ],
    },
    inbox: {
      label: 'Hộp thư của Gạo Sạch Mekong',
      tabs: ['Mới', 'Đang chờ', 'Đã xong'],
      channel: 'Zalo OA',
      intentLabel: 'Gợi ý',
      rows: [
        { who: 'Nhà hàng Sen Vàng', preview: 'Hỏi giá gạo ST25, lấy 10 tấn', state: 'Mới', tone: 'accent' as Tone, intent: 'Đặt hàng hoặc hỏi giá' },
        { who: 'Cửa hàng Bình An', preview: 'Hẹn xem hàng ở kho, giờ nào được?', state: 'Đang chờ', tone: 'neutral' as Tone, intent: 'Đặt lịch hẹn' },
        { who: 'Đại lý Phương Nam', preview: 'Cảm ơn, đã nhận hàng đủ', state: 'Đã xong', tone: 'ok' as Tone, intent: '' },
      ],
    },
    board: {
      label: 'Bảng cơ hội theo giai đoạn của Gạo Sạch Mekong',
      closeOn: 'Dự kiến chốt',
      cards: 'cơ hội',
      empty: 'Chưa có cơ hội',
      stages: [
        { name: 'Mới', tone: 'neutral' as Tone, sum: '18.000.000 ₫', deals: [{ title: 'Gạo thơm cho nhà hàng', party: 'Nhà hàng Sen Vàng', amount: '18.000.000 ₫', close: '30/11/2026' }] },
        {
          name: 'Đã liên hệ',
          tone: 'neutral' as Tone,
          sum: '292.000.000 ₫',
          deals: [
            { title: 'Gạo ST25, 10 tấn', party: 'Đại lý Phương Nam', amount: '250.000.000 ₫', close: '15/11/2026' },
            { title: 'Giao gạo hằng tuần', party: 'Cửa hàng Bình An', amount: '42.000.000 ₫', close: '20/11/2026' },
          ],
        },
        { name: 'Báo giá', tone: 'neutral' as Tone, sum: '120.000.000 ₫', deals: [{ title: 'Gạo sỉ vụ đông', party: 'Cửa hàng Hoa Mai', amount: '120.000.000 ₫', close: '10/11/2026' }] },
        { name: 'Thương lượng', tone: 'neutral' as Tone, sum: '480.000.000 ₫', deals: [{ title: 'Hợp đồng cung ứng quý IV', party: 'Công ty Thực phẩm An Phát', amount: '480.000.000 ₫', close: '05/11/2026' }] },
        { name: 'Thắng', tone: 'ok' as Tone, sum: '96.000.000 ₫', deals: [{ title: 'Gạo ST25 đợt tháng 10', party: 'Đại lý Phương Nam', amount: '96.000.000 ₫', close: '12/10/2026' }] },
        { name: 'Thua', tone: 'neutral' as Tone, sum: '0 ₫', deals: [] },
      ],
    },
    posts: {
      label: 'Lịch đăng của Gạo Sạch Mekong',
      approval: 'Mọi bài cần người duyệt trước khi đăng',
    },
    reports: {
      label: 'Báo cáo của Gạo Sạch Mekong',
      tabs: ['Hội thoại', 'Bán hàng', 'Bài đăng', 'Quảng cáo'],
      current: 1,
      title: 'Bán hàng: cơ hội theo giai đoạn',
      head: ['Giai đoạn', 'Số cơ hội', 'Tổng tiền'],
      rows: [
        { stage: 'Mới', count: '1', sum: '18.000.000 ₫' },
        { stage: 'Đã liên hệ', count: '2', sum: '292.000.000 ₫' },
        { stage: 'Báo giá', count: '1', sum: '120.000.000 ₫' },
        { stage: 'Thương lượng', count: '1', sum: '480.000.000 ₫' },
      ],
      openLabel: 'Đang mở',
      open: '5 cơ hội, 910.000.000 ₫',
      wonLabel: 'Thắng 30 ngày qua',
      won: '1 cơ hội, 96.000.000 ₫',
      readOnly: 'Báo cáo chỉ xem. Mở màn hình Cơ hội để cập nhật.',
    },
  },
} satisfies AppPageCopy & { pricing: EngagePricingCopy; fragments: object };

export type EngageCopy = typeof engageVi;
