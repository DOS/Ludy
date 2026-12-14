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
      `Ludy Marketing gom lịch đăng đa kênh, theo dõi quảng cáo Meta, Google, TikTok, Email Marketing chuẩn đồng ý và báo cáo hiệu quả về một nơi. ${N.marketing} soạn nháp, bạn duyệt.`,
  },
  ogTitle: 'Đăng bài đa kênh, quảng cáo và Email Marketing.',
  crumbLabel: 'Đường dẫn',
  hero: {
    title: 'Đăng bài đa kênh, quảng cáo và Email Marketing.',
    lead: `Lên lịch mạng xã hội, theo dõi Meta/Google/TikTok Ads, gửi Email Marketing và đo hiệu quả trên cùng một nền tảng. ${N.marketing} soạn sẵn, bạn duyệt.`,
    primary: 'Dùng thử miễn phí',
    secondary: 'Tự host miễn phí',
    note: 'Dùng ngay trên Ludy Cloud hoặc tự host AGPL-3.0 miễn phí.',
  },
  how: {
    title: 'Từ ý tưởng nội dung đến đo hiệu quả',
    lead: 'Chạy ngay với bộ mặc định cho SME, kể cả khi tắt AI.',
    steps: [
      { name: 'Soạn nháp', body: `${N.marketing} soạn nội dung đa kênh, chiến dịch email và gợi ý hashtag theo tệp khách.`, outcome: 'Có bản nháp', tone: 'accent' as Tone },
      { name: 'Bạn duyệt', body: 'Xem trước từng kênh và bấm duyệt rõ ràng trước khi lên lịch hoặc gửi thư.', outcome: 'Người duyệt giữ quyền', tone: 'neutral' as Tone },
      { name: 'Đăng & gửi', body: 'Tự động đăng đúng khung giờ trên các kênh và gửi email chuẩn đồng ý.', outcome: 'Đã phát hành', tone: 'ok' as Tone },
      { name: 'Đo hiệu quả', body: 'Gom tương tác bài đăng, chi tiêu quảng cáo và doanh thu đối chiếu với kế toán.', outcome: 'Có báo cáo', tone: 'ok' as Tone },
    ],
  },
  groups: {
    title: 'Việc Ludy Marketing làm hôm nay',
    lead: 'Ba mảng cốt lõi cho đội marketing SME chạy chung dữ liệu khách hàng và kế toán.',
    items: [
      {
        id: 'dang-bai',
        title: 'Đăng bài đa kênh & quảng cáo',
        lead: 'Soạn một lần cho nhiều kênh, duyệt rõ ràng và theo dõi chi tiêu Meta, Google, TikTok Ads.',
        points: [
          'Lên lịch Facebook, Instagram, Threads, TikTok, YouTube, LinkedIn, X, Zalo OA qua bước duyệt',
          'Theo dõi chi tiêu, hiển thị, lượt nhấp quảng cáo và đối chiếu trực tiếp với Ludy Tài chính',
        ],
      },
      {
        id: 'email-marketing',
        title: 'Email Marketing chuẩn đồng ý',
        lead: `Tạo chiến dịch, biểu mẫu đăng ký và gửi từ tên miền riêng. ${N.marketing} soạn nháp, bạn duyệt; tắt AI vẫn chạy đủ.`,
        points: [
          'Biểu mẫu đăng ký hai bước, nhãn [QC] theo Nghị định 91/2020 và hủy đăng ký một chạm',
          `${N.marketing} soạn nháp nội dung theo từng tệp khách; chỉ gửi khi người phụ trách duyệt`,
        ],
      },
      {
        id: 'bao-cao',
        title: 'Báo cáo hiệu quả trực quan',
        lead: 'Biểu đồ tiếp cận, chi tiêu quảng cáo, tỷ lệ giao thư và chuyển đổi trên một màn hình.',
        points: [
          'So sánh tương tác bài đăng và chi tiêu Ads theo kỳ, mở thẳng chi tiết từng chiến dịch',
          'Kết nối số liệu doanh thu chốt từ Ludy CRM để đo hiệu quả thực tế',
        ],
      },
    ],
  },
  soon: {
    title: 'Sắp ra mắt',
    lead: 'Chạy và tối ưu chiến dịch quảng cáo trực tiếp trong khung duyệt.',
    label: 'Sắp ra mắt',
    items: [
      { title: 'Khởi chạy Ads từ Ludy', body: 'Tạo chiến dịch Meta, Google, TikTok có hạn mức chi, nút dừng khẩn và người duyệt.' },
      { title: 'Thư viện mẫu nội dung theo ngành', body: 'Bộ lịch bài và mẫu email dựng sẵn cho cửa hàng, F&B và thương mại SME.' },
    ],
  },
  coworker: {
    title: `${N.marketing} làm gì trong Ludy Marketing`,
    lead: `${N.marketing} phụ trách đăng bài, quảng cáo, Email Marketing và báo cáo dưới sự điều phối của ${N.gm}. Tắt AI vẫn chạy đủ.`,
    doesTitle: 'Làm',
    does: [
      `${N.marketing} soạn nháp bài đăng đa kênh, chiến dịch email, gợi ý hashtag và lịch đăng`,
      `${N.marketing} tóm tắt hiệu quả tiếp cận, chi tiêu quảng cáo và chỉ ra chiến dịch cần tối ưu`,
    ],
    doesNotTitle: 'Không làm',
    doesNot: [
      'Không tự đăng bài hay tự gửi chiến dịch email khi chưa có người duyệt',
      'Không tự tiêu tiền quảng cáo hay tự thay đổi ngân sách chiến dịch',
    ],
  },
  pricing: {
    id: 'bang-gia',
    title: 'Phí quản lý quảng cáo minh bạch',
    lead: 'Biết rõ chi phí quản lý quảng cáo trên Ludy Cloud trước khi kết nối tài khoản, hoặc tự host 0 VND mãi mãi.',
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
        `Gồm AI quảng cáo cùng ${N.marketing} trong định mức dùng hợp lý hằng tháng`,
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
    title: 'Dành cho ai',
    lead: 'Gọn nhẹ cho chủ doanh nghiệp nhỏ và đội marketing SME.',
    items: [
      { title: 'Chủ doanh nghiệp nhỏ', body: 'Quản lý lịch đăng, email và chi tiêu quảng cáo tại một nơi không cần nhiều công cụ rời.' },
      { title: 'Đội marketing & bán hàng', body: 'Dùng chung tệp khách hàng từ Ludy CRM và đối chiếu chi phí Ads thẳng với kế toán.' },
      { title: 'Đội tự cài đặt', body: 'Mã nguồn mở AGPL-3.0, triển khai bằng Docker Compose và 0 VND phí quản lý Ads mãi mãi.' },
    ],
  },
  faq: {
    title: 'Câu hỏi thường gặp',
    items: [
      { q: 'Ludy Marketing tách ra từ đâu?', a: 'Tách từ Ludy Engage để tập trung sâu cho đăng bài đa kênh, quảng cáo, Email Marketing và báo cáo; Hộp thư và phễu bán hàng nằm ở Ludy CRM (/crm).' },
      { q: 'AI có tự đăng bài hay gửi email không?', a: `Không. ${N.marketing} chỉ soạn nháp để bạn duyệt. Tắt AI vẫn chạy đủ tính năng lõi.` },
      { q: 'Đã chạy Ads từ Ludy chưa?', a: 'Hiện hỗ trợ theo dõi chi tiêu và hiệu quả quảng cáo. Tạo chiến dịch có hạn mức và nút dừng sắp ra mắt.' },
      {
        q: 'Phí quản lý Ads tính thế nào?',
        a: 'Ludy Cloud: 0 VND cho 5.000.000 VND đầu/tháng do Ludy chạy, 3% phần vượt, trần 5.000.000 VND/tháng. Tự host AGPL-3.0 luôn 0 VND.',
      },
    ],
  },
  cta: {
    title: 'Bắt đầu với Ludy Marketing trong 1 phút',
    body: 'Dùng thử miễn phí trên Ludy Cloud hoặc tự host mã nguồn mở bằng Docker Compose.',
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
        draftNote: `${N.marketing} soạn nháp, bạn duyệt gửi`,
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
      steps: [`${N.marketing} soạn nháp`, 'Bạn duyệt gửi', 'Gửi đúng giờ'],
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
