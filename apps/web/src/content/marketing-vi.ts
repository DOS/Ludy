// SPDX-License-Identifier: AGPL-3.0-only
// Vietnamese copy of the Ludy Marketing page (/marketing). marketing-en.ts mirrors this shape.
// Company names, amounts and dates are example data (Gạo Sạch Mekong).
import type { EngagePricingCopy } from '../components/apps/engage-pricing';
import type { AppPageCopy } from './app-page';
import { N } from './roster';

type Tone = 'ok' | 'warn' | 'accent' | 'neutral';

export const marketingVi = {
  appName: 'Ludy Marketing',
  meta: {
    title: 'Ludy Marketing: đăng bài đa kênh, quảng cáo, Email Marketing và báo cáo',
    description:
      `Ludy Marketing gom lịch đăng đa kênh, theo dõi quảng cáo Meta, Google, TikTok, gửi Email Marketing đúng luật và báo cáo hiệu quả về một chỗ. ${N.marketing} chuẩn bị sẵn nội dung để bạn duyệt.`,
  },
  ogTitle: 'Lịch đăng bài, quảng cáo và email khách hàng trên một màn hình.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Lịch đăng bài, quảng cáo và email khách hàng trên một màn hình.',
    lead: `Lên lịch mạng xã hội, theo dõi Meta, Google, TikTok Ads, gửi Email Marketing từ tên miền riêng và xem doanh thu thực tế. ${N.marketing} chuẩn bị sẵn để bạn duyệt.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự cài mã nguồn mở AGPL-3.0 miễn phí.',
  },
  how: {
    title: 'Lên bài, chạy chiến dịch và xem hiệu quả thực tế',
    lead: 'Gọn cho đội marketing nhỏ, chạy đầy đủ ngay cả khi tắt AI.',
    steps: [
      { name: 'Lên nội dung', body: `${N.marketing} soạn sẵn bài đa kênh, thư gửi khách và gợi ý hashtag theo từng nhóm đối tượng.`, outcome: 'Có sẵn bản nháp', tone: 'accent' as Tone },
      { name: 'Xem và duyệt', body: 'Xem trước giao diện từng kênh rồi bấm duyệt trước khi bài lên sóng hoặc thư được gửi.', outcome: 'Bạn giữ quyền chốt', tone: 'neutral' as Tone },
      { name: 'Đăng bài & gửi thư', body: 'Tự đăng đúng giờ đã hẹn trên nhiều kênh và gửi email đúng quy định, dễ vào hộp thư chính.', outcome: 'Đã phát hành', tone: 'ok' as Tone },
      { name: 'So chi phí & đơn', body: 'Gom lượt tiếp cận, tiền chạy Ads và doanh thu chốt để biết kênh nào ra đơn thật.', outcome: 'Rõ hiệu quả', tone: 'ok' as Tone },
    ],
  },
  groups: {
    title: 'Những việc đội marketing làm mỗi ngày',
    lead: 'Ba mảng cốt lõi chạy chung dữ liệu khách hàng từ Ludy CRM và đối chiếu chi phí với kế toán.',
    items: [
      {
        id: 'dang-bai',
        title: 'Lên lịch đăng đa kênh & theo dõi quảng cáo',
        lead: 'Viết một lần cho nhiều kênh, duyệt rõ ràng và gom chi tiêu Meta, Google, TikTok Ads về một bảng.',
        points: [
          'Hẹn giờ đăng Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, X và Zalo OA qua bước duyệt',
          'Theo dõi tiền chi, lượt hiển thị, lượt nhấp quảng cáo và đối chiếu thẳng với Ludy Finance',
        ],
      },
      {
        id: 'email-marketing',
        title: 'Gửi Email Marketing đúng luật, tránh spam',
        lead: `Tạo chiến dịch, form đăng ký và gửi bằng tên miền công ty. ${N.marketing} gợi ý nội dung để bạn duyệt trước khi gửi.`,
        points: [
          'Form xác nhận hai bước, gắn nhãn [QC] theo Nghị định 91/2020 và nút hủy đăng ký một chạm',
          `Gửi đúng tệp khách đã đồng ý nhận tin; chỉ phát đi khi người phụ trách bấm duyệt`,
        ],
      },
      {
        id: 'bao-cao',
        title: 'Báo cáo hiệu quả nhìn là hiểu',
        lead: 'Biểu đồ tiếp cận, chi tiêu Ads, tỷ lệ giao thư và đơn chốt nằm cạnh nhau trên một màn hình.',
        points: [
          'So sánh tương tác bài đăng và chi phí quảng cáo theo kỳ, bấm vào xem ngay từng chiến dịch',
          'Lấy số liệu doanh thu chốt từ Ludy CRM để đo lãi lỗ thực tế của từng kênh',
        ],
      },
    ],
  },
  soon: {
    title: 'Đang phát triển tiếp',
    lead: 'Bổ sung khởi chạy quảng cáo trực tiếp trong khung duyệt và ngân sách kiểm soát.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Khởi chạy Ads ngay từ Ludy', body: 'Tạo chiến dịch Meta, Google, TikTok có trần ngân sách, nút dừng khẩn và người duyệt.' },
      { title: 'Thư viện mẫu nội dung theo ngành', body: 'Bộ lịch bài và mẫu email dựng sẵn cho cửa hàng, F&B và thương mại SME.' },
    ],
  },
  coworker: {
    title: `${N.marketing} đứng cùng đội marketing ở khâu nào`,
    lead: `${N.marketing} phụ trách đăng bài, quảng cáo, Email Marketing và báo cáo dưới sự điều phối của ${N.gm}. Tắt AI vẫn dùng đủ mọi tính năng.`,
    doesTitle: `${N.marketing} làm`,
    does: [
      `Soạn sẵn bài đăng đa kênh, chiến dịch email, gợi ý hashtag và khung giờ đăng phù hợp`,
      `Tóm tắt kết quả tiếp cận, tiền chạy Ads và chỉ ra chiến dịch nào đang tốn chi phí`,
    ],
    doesNotTitle: `${N.marketing} không làm`,
    doesNot: [
      'Không tự đăng bài hay tự gửi email hàng loạt khi chưa có người bấm duyệt',
      'Không tự tiêu tiền quảng cáo hay tự ý tăng giảm ngân sách chiến dịch',
    ],
  },
  pricing: {
    id: 'bang-gia',
    title: 'Phí quản lý quảng cáo minh bạch',
    lead: 'Biết rõ mức phí trên Ludy Cloud trước khi nối tài khoản quảng cáo, hoặc tự host 0 VND mãi mãi.',
    cloud: {
      name: 'Ludy Cloud (Ludy Marketing Ads)',
      badge: 'Khuyên dùng',
      price: '0 VND đến 5 triệu/tháng',
      body: '0 VND cho 5.000.000 VND đầu/tháng do Ludy chạy, 3% phần vượt, trần 5.000.000 VND/tháng.',
      tiers: [
        { label: '5.000.000 VND đầu/tháng', value: '0 VND' },
        { label: 'Phần vượt 5.000.000 VND', value: '3%' },
        { label: 'Trần tối đa/tổ chức', value: '5.000.000 VND/tháng' },
      ],
      items: [
        'Chỉ tính chiến dịch khởi chạy qua Ludy; chiến dịch tạo ngoài không tính phí',
        `Gồm phần xem trước AI quảng cáo cơ bản trong định mức thử nghiệm; thuê đồng nghiệp AI ${N.marketing} vận hành toàn diện là gói bổ sung riêng (290.000 VNĐ/tháng trên ludy.vn, 25 USD/tháng trên ludy.so)`,
        'Bạn duyệt mọi khoản chi trước khi chạy; đối soát và thu phí cuối tháng',
      ],
      cta: 'Dùng thử miễn phí',
    },
    selfHost: {
      name: 'Tự host (AGPL-3.0)',
      tag: 'AGPL-3.0',
      price: '0 VND mãi mãi',
      body: 'Không thu phí quản lý quảng cáo ở mọi mức chi tiêu.',
      items: [
        '0 VND phí quản lý quảng cáo trọn đời, không giới hạn ngân sách',
        `Tự dùng khóa AI cho ${N.marketing}, hoặc dùng đầy đủ tính năng lõi khi tắt AI`,
        'Toàn quyền dữ liệu trên máy chủ riêng bằng Docker Compose',
      ],
      cta: 'Xem cách tự host',
    },
    pilotNote: 'Giai đoạn thử nghiệm chưa bật thu phí tự động. Phí dự kiến áp dụng trên Ludy Cloud (DOS.Me) sau khi duyệt pháp lý và thuế.',
  },
  audience: {
    title: 'Ludy Marketing hợp với ai',
    lead: 'Vừa gọn cho chủ doanh nghiệp nhỏ tự làm marketing, vừa đủ chặt cho đội nhóm SME.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ', body: 'Quản lý lịch đăng, email và chi tiêu quảng cáo ở một chỗ thay vì mua nhiều công cụ rời.' },
      { title: 'Đội marketing & bán hàng', body: 'Lấy thẳng tệp khách từ Ludy CRM và đối chiếu chi phí Ads với kế toán mỗi cuối tháng.' },
      { title: 'Đội ngũ tự cài đặt', body: 'Mã nguồn mở AGPL-3.0, chạy bằng Docker Compose và 0 VND phí quản lý Ads trọn đời.' },
    ],
  },
  faq: {
    title: 'Thắc mắc thường gặp về Ludy Marketing',
    items: [
      { q: 'Ludy Marketing tách ra từ đâu?', a: 'Tách từ Ludy Engage để tập trung sâu cho đăng bài đa kênh, quảng cáo, Email Marketing và báo cáo; Hộp thư và phễu bán hàng nằm ở Ludy CRM (/crm).' },
      { q: 'AI có tự đăng bài hay tự gửi email không?', a: `Không. ${N.marketing} chỉ chuẩn bị bản nháp để bạn xem và bấm duyệt. Tắt AI vẫn dùng đủ mọi tính năng.` },
      { q: 'Hiện đã tạo chiến dịch Ads từ Ludy được chưa?', a: 'Hiện hỗ trợ theo dõi chi tiêu và hiệu quả quảng cáo. Tính năng khởi chạy chiến dịch có trần chi và nút dừng đang hoàn thiện.' },
      {
        q: 'Phí quản lý Ads tính thế nào?',
        a: `Ludy Cloud: 0 VND cho 5.000.000 VND đầu/tháng do Ludy chạy, 3% phần vượt, trần 5.000.000 VND/tháng; thuê ${N.marketing} riêng (290.000 VNĐ hoặc 25 USD/tháng). Tự host AGPL-3.0 luôn 0 VND.`,
      },
    ],
  },
  cta: {
    title: 'Bắt đầu dùng Ludy Marketing trong 1 phút',
    body: 'Mở tài khoản Ludy Cloud miễn phí hoặc tự cài mã nguồn mở bằng Docker Compose.',
    primary: 'Dùng thử miễn phí',
    secondary: 'Xem cách tự host',
  },
  fragments: {
    sample: 'Dữ liệu mẫu',
    months: ['T5', 'T6', 'T7', 'T8', 'T9', 'T10'],
    hero: {
      label: 'Trải nghiệm Ludy Marketing: lịch đăng đa kênh, quảng cáo và Email Marketing',
      subtitle: 'Đăng bài · Quảng cáo · Email Marketing',
      tablistLabel: 'Chọn màn hình trải nghiệm Marketing',
      liveHint: 'Bấm thử nút duyệt',
      resetLabel: 'Thử lại',
      tabs: [
        { id: 'posts' as const, label: 'Bài đăng & Ads' },
        { id: 'email' as const, label: 'Email Marketing' },
      ],
      posts: {
        cardTitle: 'Lịch đăng tuần',
        pendingState: 'Chờ duyệt',
        approvedState: 'Đã duyệt',
        postTitle: 'Vụ gặt ST25 mới: ưu đãi đại lý T11',
        postSchedule: 'T4 · 09:00 · 4 kênh',
        channels: ['Facebook', 'Instagram', 'Zalo OA', 'TikTok'],
        approvalNote: 'Mọi bài qua duyệt',
        approveCta: 'Duyệt bài',
        chartTitle: 'Tiếp cận (k) vs Ads (tr ₫)',
        chartAria: 'Biểu đồ tiếp cận và chi tiêu quảng cáo',
        primaryLabel: 'Tiếp cận',
        secondaryLabel: 'Chi tiêu',
        trendLabel: 'Đơn Ads',
      },
      email: {
        cardTitle: 'Chiến dịch Email T11',
        pendingState: 'Chờ duyệt gửi',
        approvedState: 'Đã lên lịch gửi',
        subjectTag: '[QC]',
        subjectLine: 'Ưu đãi gạo ST25 vụ mới cho đại lý T11',
        audienceLine: '1.240 liên hệ đồng ý · Hủy đăng ký 1 chạm',
        draftNote: `${N.marketing} gợi ý nội dung, bạn duyệt gửi`,
        approveCta: 'Duyệt gửi email',
        kpiSentLabel: 'Tệp nhận',
        kpiSentValue: '1.240',
        kpiSentDelta: '+64 tuần này',
        kpiDeliveryLabel: 'Tỷ lệ giao',
        kpiDeliveryValue: '99,4%',
        kpiDeliveryDelta: 'Tên miền riêng',
        kpiOpenLabel: 'Tỷ lệ mở',
        kpiOpenValue: '42,8%',
        kpiOpenDelta: '+5,2%',
      },
    },
    posts: {
      label: 'Lịch đăng đa kênh, luồng duyệt bài và theo dõi quảng cáo',
      title: 'Lịch đăng & Quảng cáo',
      badge: '4 kênh',
      weekTitle: 'Lịch tuần · 5 bài',
      weekDays: [
        { day: 'T2', channel: 'FB + IG', tone: 'ok' as Tone },
        { day: 'T3', channel: 'Zalo', tone: 'ok' as Tone },
        { day: 'T4', channel: 'TikTok', tone: 'warn' as Tone },
        { day: 'T5', channel: 'FB + YT', tone: 'neutral' as Tone },
        { day: 'T6', channel: '4 kênh', tone: 'ok' as Tone },
      ],
      steps: [`${N.marketing} soạn`, 'Bạn duyệt', 'Tự đăng'],
      adsTitle: 'Chi tiêu Ads T10',
      adsMetric: '13,2 tr ₫ · 56k hiển thị',
      adsDelta: '+22% ROAS',
    },
    email: {
      label: 'Chiến dịch Email Marketing, biểu mẫu đăng ký và luồng duyệt gửi',
      title: 'Email Marketing',
      domain: 'mail.gaosachmekong.vn',
      badge: 'Tên miền đã xác minh',
      subjectTag: '[QC]',
      subjectLine: 'Ưu đãi gạo ST25 vụ mới cho đại lý T11',
      audienceChip: '1.240 liên hệ đồng ý',
      complianceChip: 'Hủy đăng ký 1 chạm',
      steps: [`${N.marketing} chuẩn bị`, 'Bạn duyệt gửi', 'Gửi đúng giờ'],
      formTitle: 'Biểu mẫu đăng ký',
      formMeta: 'Xác nhận hai bước · +64 tuần này',
      deliveryTitle: 'Tỷ lệ giao thư',
      deliveryValue: '99,4%',
      deliveryNote: 'Chạy đủ khi tắt AI',
    },
    reports: {
      label: 'Báo cáo biểu đồ doanh thu, chuyển đổi và quảng cáo',
      title: 'Báo cáo Marketing',
      badge: '30 ngày qua',
      kpis: [
        { label: 'Tiếp cận MXH', value: '56k', delta: '+18%', tone: 'accent' as Tone },
        { label: 'Doanh thu Ads', value: '96 tr ₫', delta: '+22% ROAS', tone: 'ok' as Tone },
        { label: 'Giao email', value: '99,4%', delta: '1.240 liên hệ', tone: 'ok' as Tone },
      ],
      trendTitle: 'Doanh thu chốt vs Chi tiêu Ads (tr ₫)',
      trendAria: 'Biểu đồ doanh thu chốt và chi tiêu quảng cáo 6 tháng',
      primaryLabel: 'Doanh thu',
      secondaryLabel: 'Chi tiêu Ads',
      trendLabel: 'Lợi nhuận',
      funnelTitle: 'Chuyển đổi chiến dịch',
      funnelAria: 'Biểu đồ phễu chuyển đổi chiến dịch marketing',
      funnelLabels: ['Lượt nhấp', 'Đăng ký', 'Chốt đơn'],
      donutTitle: 'Phân bổ ngân sách Ads',
      donutAria: 'Biểu đồ tròn phân bổ ngân sách quảng cáo theo kênh',
      donutCenter: '13,2 tr',
      donutSub: 'Tháng 10',
      donutLabels: [
        { label: 'Meta Ads', display: '6,8 tr' },
        { label: 'TikTok Ads', display: '3,6 tr' },
        { label: 'Google Ads', display: '2,1 tr' },
        { label: 'Zalo Ads', display: '0,7 tr' },
      ],
      readOnly: 'Số liệu cập nhật tự động từ bài đăng, quảng cáo, Email Marketing và Ludy CRM.',
    },
  },
} satisfies AppPageCopy & { pricing: EngagePricingCopy; fragments: object };

export type MarketingCopy = typeof marketingVi;
