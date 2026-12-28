// SPDX-License-Identifier: AGPL-3.0-only
// Option A Ludy Cloud pricing (per-org flat platform tiers, monthly operational AI coworker add-ons,
// top-ups, Founding SME Offer, and AGPL-3.0 Self-Host) for ludy.vn (VND) and ludy.so (USD).
import type { Edition } from '../lib/edition';
import { N } from './roster';
import { STATS } from './stats';

export type BillingCycle = 'monthly' | 'annual';

export interface PricingTier {
  key: 'free' | 'starter' | 'growth' | 'scale';
  name: string;
  users: string;
  monthlyPrice: string;
  annualPrice: string;
  period: string;
  annualNote: string;
  popular: boolean;
  popularBadge: string;
  summary: string;
  items: readonly string[];
  cta: string;
}

export interface PricingCoworkerAddon {
  key: 'finance' | 'sales' | 'marketing';
  name: string;
  domains: string;
  price: string;
  period: string;
  summary: string;
}

export interface PricingTopUp {
  label: string;
  price: string;
  note: string;
}

export interface PricingCopy {
  title: string;
  lead: string;
  platformStrip: {
    label: string;
    apps: readonly string[];
    note: string;
  };
  billing: {
    groupLabel: string;
    monthly: string;
    annual: string;
    saveBadge: string;
    monthlyHint: string;
    annualHint: string;
    pilotNotice: string;
  };
  tiers: readonly PricingTier[];
  coworkers: {
    title: string;
    badge: string;
    lead: string;
    items: readonly PricingCoworkerAddon[];
    combo: {
      badge: string;
      name: string;
      members: string;
      price: string;
      period: string;
      summary: string;
      cta: string;
    };
  };
  topUps: {
    title: string;
    validity: string;
    items: readonly PricingTopUp[];
  };
  founding: {
    badge: string;
    title: string;
    body: string;
    perks: readonly string[];
    cta: string;
  };
  selfHost: {
    tag: string;
    name: string;
    price: string;
    body: string;
    items: readonly string[];
    command: string;
    copy: string;
    copied: string;
    copyFail: string;
    openHint: string;
    cta: string;
  };
}

export const pricingVi: PricingCopy = {
  title: 'Bảng giá trọn gói theo doanh nghiệp, không tính phí từng ghế',
  lead: `Một gói duy nhất gồm đủ 9 ứng dụng cốt lõi qua ${STATS.modules} phân hệ, gồm cả Ludy AI (${N.gm} đi kèm theo hạn mức AI của gói). Thuê thêm đồng nghiệp AI vận hành khi đội ngũ cần, hoặc tự host mã nguồn mở miễn phí mãi mãi.`,
  platformStrip: {
    label: 'Mọi gói Cloud đều bao gồm đủ 9 ứng dụng cốt lõi, gồm cả Ludy AI',
    apps: [
      'Ludy Finance',
      'Ludy Teamwork',
      'Ludy CRM',
      'Ludy Marketing',
      'Ludy HRM',
      'Ludy eSign',
      'Ludy Messenger',
      'Ludy Analytics',
      'Ludy AI',
    ],
    note: `Gồm đủ 9 ứng dụng cốt lõi (Finance, Teamwork, CRM, Marketing, HRM, eSign, Messenger, Analytics và Ludy AI) với ${N.gm} điều phối trên dữ liệu của bạn.`,
  },
  billing: {
    groupLabel: 'Chọn chu kỳ thanh toán',
    monthly: 'Trả theo tháng',
    annual: 'Trả theo năm',
    saveBadge: '-20%',
    monthlyHint: 'Biểu phí dự kiến theo tháng; nâng cấp hoặc hủy linh hoạt khi bật thanh toán.',
    annualHint: 'Tiết kiệm 20% khi thanh toán theo năm (hiển thị giá quy đổi mỗi tháng).',
    pilotNotice: `Giai đoạn thử nghiệm chưa bật thu phí tự động cho các gói trả phí, đồng nghiệp AI hay gói nạp bổ sung. Tài khoản mới mở hôm nay được dùng thử miễn phí đủ 9 ứng dụng cốt lõi (gồm cả ${N.gm}) trong hạn mức AI thử nghiệm.`,
  },
  tiers: [
    {
      key: 'free',
      name: 'Free OPC',
      users: '1 thành viên',
      monthlyPrice: '0 VNĐ',
      annualPrice: '0 VNĐ',
      period: '/tháng',
      annualNote: 'Miễn phí không cần thẻ',
      popular: false,
      popularBadge: '',
      summary: 'Dành cho doanh nghiệp một người bắt đầu vận hành gọn trên một hệ thống.',
      items: [
        'Đủ 9 ứng dụng cốt lõi, gồm cả Ludy AI',
        '5 hợp đồng eSign / tháng',
        '500 email / tháng',
        '1 GB lưu trữ chứng từ',
        `Hạn mức AI cho ${N.gm} ~15.000 VNĐ/tháng`,
      ],
      cta: 'Bắt đầu miễn phí',
    },
    {
      key: 'starter',
      name: 'Starter SME',
      users: 'Tối đa 5 thành viên',
      monthlyPrice: '490.000 VNĐ',
      annualPrice: '390.000 VNĐ',
      period: '/tháng',
      annualNote: 'Thanh toán theo năm, tiết kiệm 20%',
      popular: false,
      popularBadge: '',
      summary: 'Gọn nhẹ cho đội ngũ nhỏ cần kế toán, bán hàng, nhân sự và ký số chung một gốc.',
      items: [
        'Đủ 9 ứng dụng cốt lõi, gồm cả Ludy AI',
        '30 hợp đồng eSign / tháng',
        '3.000 email / tháng',
        '10 GB lưu trữ chứng từ',
        `Hạn mức AI cho ${N.gm} ~80.000 VNĐ/tháng`,
      ],
      cta: 'Dùng thử miễn phí',
    },
    {
      key: 'growth',
      name: 'Growth SME',
      users: 'Tối đa 20 thành viên',
      monthlyPrice: '1.490.000 VNĐ',
      annualPrice: '1.190.000 VNĐ',
      period: '/tháng',
      annualNote: 'Thanh toán theo năm, tiết kiệm 20%',
      popular: true,
      popularBadge: 'Phổ biến',
      summary: 'Phù hợp doanh nghiệp đang tăng trưởng với nhiều phòng ban cùng làm việc.',
      items: [
        'Đủ 9 ứng dụng cốt lõi, gồm cả Ludy AI',
        '150 hợp đồng eSign / tháng',
        '15.000 email / tháng',
        '50 GB lưu trữ chứng từ',
        `Hạn mức AI cho ${N.gm} ~200.000 VNĐ/tháng`,
      ],
      cta: 'Dùng thử miễn phí',
    },
    {
      key: 'scale',
      name: 'Scale SME',
      users: 'Tối đa 50 thành viên',
      monthlyPrice: '2.990.000 VNĐ',
      annualPrice: '2.390.000 VNĐ',
      period: '/tháng',
      annualNote: 'Thanh toán theo năm, tiết kiệm 20%',
      popular: false,
      popularBadge: '',
      summary: 'Cho doanh nghiệp quy mô vừa có lượng chứng từ, hợp đồng và chiến dịch lớn.',
      items: [
        'Đủ 9 ứng dụng cốt lõi, gồm cả Ludy AI',
        '400 hợp đồng eSign / tháng',
        '50.000 email / tháng',
        '150 GB lưu trữ chứng từ',
        `Hạn mức AI cho ${N.gm} ~450.000 VNĐ/tháng`,
      ],
      cta: 'Dùng thử miễn phí',
    },
  ],
  coworkers: {
    title: 'Thuê thêm đồng nghiệp AI vận hành theo tháng',
    badge: 'Dùng được trên mọi gói, kể cả Free OPC',
    lead: 'Mỗi đồng nghiệp AI là một nhân sự vận hành chuyên biệt theo phòng ban, đi kèm hạn mức ngân sách AI tiêu chuẩn hàng tháng, báo cáo cho người quản lý và luôn chờ bạn duyệt trước khi chốt sổ hay gửi khách.',
    items: [
      {
        key: 'finance',
        name: N.finance,
        domains: 'Ludy Finance & Ludy HRM',
        price: '290.000 VNĐ',
        period: '/tháng',
        summary: 'Đọc hóa đơn, chạy kiểm tra 5 bước, soạn sẵn bút toán TT133 và rà biến động bảng lương.',
      },
      {
        key: 'sales',
        name: N.sales,
        domains: 'Inbox & Ludy CRM',
        price: '290.000 VNĐ',
        period: '/tháng',
        summary: 'Soạn sẵn phản hồi hộp thư đa kênh, theo sát cơ hội bán hàng và đề xuất khung lịch hẹn.',
      },
      {
        key: 'marketing',
        name: N.marketing,
        domains: 'Ludy Marketing & Ads',
        price: '290.000 VNĐ',
        period: '/tháng',
        summary: 'Đồng nghiệp AI vận hành toàn diện lịch đăng đa kênh, chiến dịch Email và theo dõi ROAS Ads (tách biệt với phần xem trước AI quảng cáo thử nghiệm và phí quản lý ngân sách Ads vượt 5 triệu/tháng trên trang Ludy Marketing).',
      },
    ],
    combo: {
      badge: 'Tiết kiệm 20%',
      name: 'Combo Full AI Team',
      members: `${N.finance} + ${N.sales} + ${N.marketing}`,
      price: '690.000 VNĐ',
      period: '/tháng',
      summary: 'Thuê trọn bộ cả 3 đồng nghiệp AI vận hành, kèm sẵn hạn mức ngân sách AI tiêu chuẩn cho từng vị trí.',
      cta: 'Liên hệ đặt trước Combo AI',
    },
  },
  topUps: {
    title: 'Gói nạp bổ sung (Top-up) linh hoạt',
    validity: 'Mở nạp bổ sung khi bật thanh toán tự động; hạn mức nạp có hiệu lực 12 tháng kể từ ngày nạp, chỉ mua khi dùng vượt hạn mức tháng.',
    items: [
      { label: 'AI Credit', price: '100.000 / 500.000 VNĐ', note: 'Nạp thêm hạn mức chạy AI khi cao điểm.' },
      { label: 'Hợp đồng eSign thêm', price: '2.000 VNĐ/HĐ', note: 'Tính theo hợp đồng phát sinh ngoài hạn mức gói.' },
      { label: 'Email gửi thêm', price: '10.000 VNĐ / 1.000 email', note: 'Dùng cho chiến dịch và thông báo khách hàng.' },
      { label: 'Zalo ZNS', price: 'Ví Zalo doanh nghiệp', note: 'Thanh toán trực tiếp từ ví Zalo của doanh nghiệp, không thu thêm phụ phí.' },
    ],
  },
  founding: {
    badge: '50 doanh nghiệp tiên phong',
    title: 'Ưu đãi Founding SME',
    body: 'Dành cho 50 doanh nghiệp SME đầu tiên đồng hành cùng Ludy Cloud trong giai đoạn mở rộng.',
    perks: [
      'Giảm 50% trong 12 tháng đầu cho gói Starter SME hoặc Growth SME',
      'Dùng thử miễn phí 3 tháng cho 1 đồng nghiệp AI vận hành',
      'Hỗ trợ nhập dữ liệu ban đầu miễn phí cùng đội triển khai',
    ],
    cta: 'Đăng ký suất Founding SME',
  },
  selfHost: {
    tag: 'AGPL-3.0',
    name: 'Tự host mã nguồn mở',
    price: '0 VNĐ mãi mãi',
    body: 'Toàn bộ mã nguồn mở gồm đủ 9 ứng dụng cốt lõi (gồm cả Ludy AI), chạy gọn bằng Docker Compose trên hạ tầng của công ty bạn.',
    items: [
      'Đủ 9 ứng dụng cốt lõi (gồm cả Ludy AI) và toàn bộ bộ kiểm thử',
      'Khởi chạy một lệnh qua Docker Compose, không khóa tính năng',
      'Tự chọn model AI bất kỳ, hỗ trợ chạy nội bộ theo ngân sách riêng',
      'Dữ liệu lưu hoàn toàn trên máy chủ của bạn, xuất toàn bộ bất kỳ lúc nào',
    ],
    command: 'git clone https://github.com/DOS/Ludy.git\ncd Ludy\ndocker compose up',
    copy: 'Chép lệnh',
    copied: 'Đã chép',
    copyFail: 'Không chép được. Hãy chọn lệnh và chép thủ công.',
    openHint: 'Sau khi khởi động, mở http://localhost:8080 để tạo tài khoản đầu tiên.',
    cta: 'Hướng dẫn tự host',
  },
};

export const pricingEn: PricingCopy = {
  title: 'Flat per-organization pricing, zero per-seat penalty',
  lead: `Every Ludy Cloud plan includes all 9 core apps across ${STATS.modules} modules, including Ludy AI (${N.gm} included within your plan AI cap). Hire monthly operational AI coworkers when you need extra capacity, or self-host free forever under AGPL-3.0.`,
  platformStrip: {
    label: 'Every Cloud plan includes all 9 core apps, including Ludy AI',
    apps: [
      'Ludy Finance',
      'Ludy Teamwork',
      'Ludy CRM',
      'Ludy Marketing',
      'Ludy HRM',
      'Ludy eSign',
      'Ludy Messenger',
      'Ludy Analytics',
      'Ludy AI',
    ],
    note: `Includes all 9 core apps (Finance, Teamwork, CRM, Marketing, HRM, eSign, Messenger, Analytics, and Ludy AI) with ${N.gm} coordinating work across your live workspace.`,
  },
  billing: {
    groupLabel: 'Select billing cycle',
    monthly: 'Monthly',
    annual: 'Annual',
    saveBadge: '-20%',
    monthlyHint: 'Planned monthly rate; upgrade or cancel anytime once online checkout opens.',
    annualHint: 'Save 20%+ with annual billing (shown as effective monthly rate).',
    pilotNotice: `Pilot notice: automatic billing is not live yet for paid plans, AI coworker add-ons, or top-ups. New accounts created today start free with all 9 core apps, including ${N.gm}, within a pilot AI allowance.`,
  },
  tiers: [
    {
      key: 'free',
      name: 'Free OPC',
      users: '1 user',
      monthlyPrice: '0 USD',
      annualPrice: '0 USD',
      period: '/month',
      annualNote: 'Free forever, no card required',
      popular: false,
      popularBadge: '',
      summary: 'Built for solo founders running their whole company from one workspace.',
      items: [
        'All 9 core apps, including Ludy AI',
        '5 eSign contracts / month',
        '500 emails / month',
        '1 GB document storage',
        `${N.gm} AI cap ~0.5 USD/month`,
      ],
      cta: 'Start free',
    },
    {
      key: 'starter',
      name: 'Starter SME',
      users: 'Up to 5 users',
      monthlyPrice: '39 USD',
      annualPrice: '29 USD',
      period: '/month',
      annualNote: 'Billed annually, save 20%+',
      popular: false,
      popularBadge: '',
      summary: 'For small teams uniting accounting, CRM, HR, and e-signing on one ledger.',
      items: [
        'All 9 core apps, including Ludy AI',
        '30 eSign contracts / month',
        '3,000 emails / month',
        '10 GB document storage',
        `${N.gm} AI cap ~3 USD/month`,
      ],
      cta: 'Start free pilot',
    },
    {
      key: 'growth',
      name: 'Growth SME',
      users: 'Up to 20 users',
      monthlyPrice: '99 USD',
      annualPrice: '79 USD',
      period: '/month',
      annualNote: 'Billed annually, save 20%',
      popular: true,
      popularBadge: 'Popular',
      summary: 'For growing SMEs with multiple departments collaborating on shared data.',
      items: [
        'All 9 core apps, including Ludy AI',
        '150 eSign contracts / month',
        '15,000 emails / month',
        '50 GB document storage',
        `${N.gm} AI cap ~8 USD/month`,
      ],
      cta: 'Start free pilot',
    },
    {
      key: 'scale',
      name: 'Scale SME',
      users: 'Up to 50 users',
      monthlyPrice: '199 USD',
      annualPrice: '159 USD',
      period: '/month',
      annualNote: 'Billed annually, save 20%',
      popular: false,
      popularBadge: '',
      summary: 'For larger SMEs handling high invoice, contract, and campaign volumes.',
      items: [
        'All 9 core apps, including Ludy AI',
        '400 eSign contracts / month',
        '50,000 emails / month',
        '150 GB document storage',
        `${N.gm} AI cap ~18 USD/month`,
      ],
      cta: 'Start free pilot',
    },
  ],
  coworkers: {
    title: 'Monthly operational AI coworker add-ons',
    badge: 'Available on all plans, including Free OPC',
    lead: 'Each AI coworker is a dedicated operational worker for a department, including a standard monthly AI budget, clear manager oversight, and mandatory human approval before posting or sending.',
    items: [
      {
        key: 'finance',
        name: N.finance,
        domains: 'Ludy Finance & Ludy HRM',
        price: '25 USD',
        period: '/month',
        summary: 'Parses invoices, runs 5-step checks, drafts journal entries, and reviews payroll variances.',
      },
      {
        key: 'sales',
        name: N.sales,
        domains: 'Inbox & Ludy CRM',
        price: '25 USD',
        period: '/month',
        summary: 'Drafts omnichannel inbox replies, tracks deal follow-ups, and suggests booking slots.',
      },
      {
        key: 'marketing',
        name: N.marketing,
        domains: 'Ludy Marketing & Ads',
        price: '25 USD',
        period: '/month',
        summary: 'Full operational AI coworker for multi-channel social schedules, Email campaigns, and Ads ROAS tracking (separate from the basic pilot Ads AI preview and managed ad-spend fee above the free threshold on the Ludy Marketing page).',
      },
    ],
    combo: {
      badge: 'Save 20%',
      name: 'Full AI Team Combo',
      members: `${N.finance} + ${N.sales} + ${N.marketing}`,
      price: '59 USD',
      period: '/month',
      summary: 'Hire all 3 operational AI coworkers together with standard monthly AI budgets included for each role.',
      cta: 'Request Combo early access',
    },
  },
  topUps: {
    title: 'Flexible usage top-ups',
    validity: 'Available once online checkout launches; top-up credits stay valid for 12 months from purchase and are only needed above monthly caps.',
    items: [
      { label: 'AI Credit', price: '10 / 50 USD', note: 'Extra AI compute budget for peak periods.' },
      { label: 'Extra eSign', price: '0.20 USD/contract', note: 'Pay-as-you-go contracts above your monthly cap.' },
      { label: 'Extra Email', price: '1 USD / 1,000 emails', note: 'Additional transactional and campaign emails.' },
      { label: 'Zalo ZNS', price: 'Direct to Zalo wallet', note: 'Billed directly via your Zalo business wallet with zero markup.' },
    ],
  },
  founding: {
    badge: '50 pioneer SMEs',
    title: 'Founding SME Offer',
    body: 'Limited launch offer for the first 50 SMEs joining Ludy Cloud.',
    perks: [
      '50% off your first 12 months on Starter SME or Growth SME',
      '3-month free trial of 1 operational AI coworker',
      'Free initial data onboarding with our team',
    ],
    cta: 'Claim Founding SME Offer',
  },
  selfHost: {
    tag: 'AGPL-3.0',
    name: 'Self-host open source',
    price: '0 USD forever',
    body: 'The full open-source stack with all 9 core apps (including Ludy AI), running in one command via Docker Compose on your own hardware.',
    items: [
      'All 9 core apps (including Ludy AI) and every safety check included',
      'Single command with Docker Compose and no feature gates',
      'Connect any cloud or local AI model on your own budget',
      'Data stays completely inside your server with full export anytime',
    ],
    command: 'git clone https://github.com/DOS/Ludy.git\ncd Ludy\ndocker compose up',
    copy: 'Copy command',
    copied: 'Copied',
    copyFail: 'Could not copy. Select the command and copy it by hand.',
    openHint: 'Once started, open http://localhost:8080 to create the first account.',
    cta: 'Self-host guide',
  },
};

const EN_VND_TIERS: Record<PricingTier['key'], { monthly: string; annual: string; cap: string }> = {
  free: { monthly: '0 VND', annual: '0 VND', cap: `${N.gm} AI cap ~15,000 VND/month` },
  starter: { monthly: '490,000 VND', annual: '390,000 VND', cap: `${N.gm} AI cap ~80,000 VND/month` },
  growth: { monthly: '1,490,000 VND', annual: '1,190,000 VND', cap: `${N.gm} AI cap ~200,000 VND/month` },
  scale: { monthly: '2,990,000 VND', annual: '2,390,000 VND', cap: `${N.gm} AI cap ~450,000 VND/month` },
};

const VI_USD_TIERS: Record<PricingTier['key'], { monthly: string; annual: string; cap: string }> = {
  free: { monthly: '0 USD', annual: '0 USD', cap: `Hạn mức AI cho ${N.gm} ~0,5 USD/tháng` },
  starter: { monthly: '39 USD', annual: '29 USD', cap: `Hạn mức AI cho ${N.gm} ~3 USD/tháng` },
  growth: { monthly: '99 USD', annual: '79 USD', cap: `Hạn mức AI cho ${N.gm} ~8 USD/tháng` },
  scale: { monthly: '199 USD', annual: '159 USD', cap: `Hạn mức AI cho ${N.gm} ~18 USD/tháng` },
};

// Keep price currency bound to edition (ludy.vn = VND, ludy.so = USD) regardless of UI language toggle.
export function pricingForEdition(pricing: PricingCopy, edition: Edition, lang: 'vi' | 'en'): PricingCopy {
  if (edition === 'vn' && lang === 'en') {
    const topUpPrices = ['100,000 / 500,000 VND', '2,000 VND/contract', '10,000 VND / 1,000 emails'] as const;
    return {
      ...pricing,
      billing: { ...pricing.billing, annualHint: 'Save 20% with annual billing (shown as effective monthly rate).' },
      tiers: pricing.tiers.map((tier) => ({
        ...tier,
        monthlyPrice: EN_VND_TIERS[tier.key].monthly,
        annualPrice: EN_VND_TIERS[tier.key].annual,
        annualNote: tier.key === 'free' ? tier.annualNote : 'Billed annually, save 20%',
        items: [...tier.items.slice(0, -1), EN_VND_TIERS[tier.key].cap],
      })),
      coworkers: {
        ...pricing.coworkers,
        items: pricing.coworkers.items.map((item) => ({ ...item, price: '290,000 VND' })),
        combo: { ...pricing.coworkers.combo, price: '690,000 VND' },
      },
      topUps: {
        ...pricing.topUps,
        items: pricing.topUps.items.map((item, idx) => ({ ...item, price: topUpPrices[idx] ?? item.price })),
      },
      selfHost: { ...pricing.selfHost, price: '0 VND forever' },
    };
  }

  if (edition === 'global' && lang === 'vi') {
    const topUpPrices = ['10 / 50 USD', '0,20 USD/HĐ', '1 USD / 1.000 email'] as const;
    return {
      ...pricing,
      billing: {
        ...pricing.billing,
        annualHint: 'Tiết kiệm từ 20% khi thanh toán theo năm (hiển thị giá quy đổi mỗi tháng).',
        pilotNotice: `Giai đoạn thử nghiệm chưa bật thu phí tự động cho các gói trả phí, đồng nghiệp AI hay gói nạp bổ sung. Tài khoản mới mở hôm nay được dùng thử miễn phí các ứng dụng vận hành cùng Messenger, Analytics và ${N.gm} trong hạn mức AI thử nghiệm (Ludy Finance đa tiền tệ ngoài VND đang mở rộng tiếp theo).`,
      },
      tiers: pricing.tiers.map((tier) => ({
        ...tier,
        monthlyPrice: VI_USD_TIERS[tier.key].monthly,
        annualPrice: VI_USD_TIERS[tier.key].annual,
        annualNote: tier.key === 'starter' ? 'Thanh toán theo năm, tiết kiệm từ 20%' : tier.annualNote,
        items: [...tier.items.slice(0, -1), VI_USD_TIERS[tier.key].cap],
      })),
      coworkers: {
        ...pricing.coworkers,
        items: pricing.coworkers.items.map((item) => ({ ...item, price: '25 USD' })),
        combo: { ...pricing.coworkers.combo, price: '59 USD' },
      },
      topUps: {
        ...pricing.topUps,
        items: pricing.topUps.items.map((item, idx) => ({ ...item, price: topUpPrices[idx] ?? item.price })),
      },
      selfHost: { ...pricing.selfHost, price: '0 USD mãi mãi' },
    };
  }

  return pricing;
}
