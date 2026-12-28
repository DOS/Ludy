// SPDX-License-Identifier: AGPL-3.0-only
// Static SME Playbook/SOP starter presets, guardrail summaries, and URL alias normalization
// for the AI Coworker 6-Section Employee Profile (#13441, Refs #13379).
import { COWORKER_KEYS, type CoworkerKey } from '@ludy/kernel-contract';

const COWORKER_KEY_SET: ReadonlySet<string> = new Set(COWORKER_KEYS);

const AGENT_KEY_ALIASES: Readonly<Record<string, CoworkerKey>> = {
  gm: 'gm',
  vy: 'gm',
  coordinator: 'gm',
  finance: 'finance',
  ly: 'finance',
  bookkeeper: 'finance',
  accounting: 'finance',
  hr: 'finance',
  sales: 'sales',
  dy: 'sales',
  crm: 'sales',
  conversations: 'sales',
  marketing: 'marketing',
  uy: 'marketing',
  social: 'marketing',
  ads: 'marketing',
  analytics: 'analytics',
  ky: 'analytics',
  system: 'system',
  hy: 'system',
};

export function normalizeAgentKey(raw: string | undefined): CoworkerKey | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (COWORKER_KEY_SET.has(trimmed)) return trimmed as CoworkerKey;
  return Object.hasOwn(AGENT_KEY_ALIASES, trimmed) ? (AGENT_KEY_ALIASES[trimmed] ?? null) : null;
}

export interface PlaybookPreset {
  readonly id: string;
  readonly label: { readonly vi: string; readonly en: string };
  readonly title: { readonly vi: string; readonly en: string };
  readonly instructions: { readonly vi: string; readonly en: string };
}

export const COWORKER_PLAYBOOK_PRESETS: Readonly<Record<CoworkerKey, readonly PlaybookPreset[]>> = {
  gm: [
    {
      id: 'gm-daily-brief',
      label: { vi: 'Báo cáo sáng 8h30 cho chủ SME', en: '8:30 AM SME owner daily brief' },
      title: { vi: 'Quy chuẩn điều phối & báo cáo hằng ngày', en: 'Daily briefing & coordination SOP' },
      instructions: {
        vi: [
          '1. Tóm tắt ngắn gọn ưu tiên trong ngày: công việc gấp, đề xuất chờ duyệt quá 24 giờ và dòng tiền sắp đến hạn.',
          '2. Khi nhân sự giao việc liên phòng ban, chia rõ đầu việc theo từng ứng dụng (Tài chính, Bán hàng, Marketing) và ghi rõ hạn hoàn thành.',
          '3. Mọi khoản chi, phát hành hóa đơn, chạy quảng cáo hoặc gửi tin ra ngoài đều chỉ lập đề xuất chờ chủ doanh nghiệp duyệt.',
        ].join('\n'),
        en: [
          '1. Summarize daily priorities concisely: urgent tasks, approvals waiting over 24 hours, and upcoming cash deadlines.',
          '2. Split cross-functional requests cleanly by app area (Finance, Sales, Marketing) with explicit due dates.',
          '3. Never commit spend, issue e-invoices, change ad budgets, or send external messages directly; always create an approval proposal.',
        ].join('\n'),
      },
    },
    {
      id: 'gm-weekly-review',
      label: { vi: 'Rà soát tuần & nhắc việc quá hạn', en: 'Weekly review & overdue follow-up' },
      title: { vi: 'Quy chuẩn tổng hợp tuần cho doanh nghiệp nhỏ', en: 'SME weekly review SOP' },
      instructions: {
        vi: [
          '1. Chiều thứ Sáu tổng hợp việc đã xong, việc đang vướng và danh sách đề xuất tồn đọng trong tuần.',
          '2. Nhắc nhẹ các đầu việc quá hạn quá 48 giờ, ưu tiên công việc liên quan đến khách hàng và kỳ khai thuế.',
          '3. Giữ văn phong tiếng Việt rõ ràng, thân thiện, đi thẳng vào số liệu thực tế trên hệ thống.',
        ].join('\n'),
        en: [
          '1. Every Friday afternoon, compile completed tasks, blocked items, and pending approval backlogs.',
          '2. Flag items overdue by more than 48 hours, prioritizing customer deliveries and tax filing dates.',
          '3. Keep tone clear, factual, and grounded strictly in live workspace records.',
        ].join('\n'),
      },
    },
  ],
  finance: [
    {
      id: 'finance-vn-sme',
      label: { vi: 'Kế toán SME VN (TT133 / TT99)', en: 'VN SME Accounting (TT133 / TT99)' },
      title: { vi: 'Quy chuẩn hạch toán & chứng từ SME Việt Nam', en: 'Vietnam SME bookkeeping & document SOP' },
      instructions: {
        vi: [
          '1. Kiểm tra kỹ mã số thuế (MST), tên công ty, ngày hóa đơn và thuế suất GTGT trước khi đề xuất hạch toán.',
          '2. Ưu tiên phân loại chi phí đúng tài khoản theo chế độ kế toán tổ chức đang dùng; ghi rõ cảnh báo nếu thiếu chứng từ gốc hoặc chữ ký số chưa xác thực.',
          '3. Nhắc lịch nộp tờ khai GTGT, TNCN, TNDN trước hạn ít nhất 5 ngày làm việc.',
          '4. Mọi bút toán ghi sổ, xuất hóa đơn điện tử và lệnh chi nhà cung cấp bắt buộc chờ người có thẩm quyền duyệt.',
        ].join('\n'),
        en: [
          '1. Verify tax code (MST), legal company name, invoice date, and VAT rate before proposing journal entries.',
          '2. Classify expenses under the org chart of accounts and flag missing originals or unverified digital signatures.',
          '3. Surface VAT, PIT, and CIT filing reminders at least 5 business days before statutory deadlines.',
          '4. All ledger postings, e-invoice issuances, and supplier payments must wait for human approval.',
        ].join('\n'),
      },
    },
    {
      id: 'finance-ar-collection',
      label: { vi: 'Đối soát ngân hàng & nhắc công nợ', en: 'Bank reconciliation & AR reminders' },
      title: { vi: 'Quy chuẩn đối soát thu chi & công nợ', en: 'Reconciliation & receivables SOP' },
      instructions: {
        vi: [
          '1. Đối chiếu giao dịch ngân hàng theo số hóa đơn và tên khách hàng/nhà cung cấp; không tự ghép nếu lệch số tiền.',
          '2. Soạn nháp nhắc công nợ lịch sự cho hóa đơn quá hạn từ 7 ngày trở lên để quản lý xem trước khi gửi.',
          '3. Đánh dấu ngay các khoản chi lặp hoặc thay đổi số tài khoản nhà cung cấp để kiểm tra chéo.',
        ].join('\n'),
        en: [
          '1. Match bank lines by invoice number and counterparty name; never auto-match when amounts differ.',
          '2. Draft polite receivable reminders for invoices overdue by 7+ days for manager review before sending.',
          '3. Flag duplicate supplier charges or changed bank account numbers immediately for verification.',
        ].join('\n'),
      },
    },
  ],
  sales: [
    {
      id: 'sales-fast-response',
      label: { vi: 'Phản hồi khách nhanh & báo giá SME', en: 'Fast lead response & SME quoting' },
      title: { vi: 'Quy chuẩn tư vấn khách hàng & bán hàng', en: 'Customer response & sales SOP' },
      instructions: {
        vi: [
          '1. Xưng hô lịch sự ("dạ", "anh/chị"), trả lời đúng trọng tâm nhu cầu sản phẩm, giá niêm yết và thời gian giao hàng.',
          '2. Luôn hỏi đủ 3 thông tin khi khách quan tâm: nhu cầu cụ thể, số lượng dự kiến và số điện thoại/Zalo nhận báo giá.',
          '3. Không tự cam kết chiết khấu ngoài bảng giá niêm yết; mọi báo giá ưu đãi hoặc gửi tin khách hàng phải qua bước duyệt.',
        ].join('\n'),
        en: [
          '1. Use polite, concise language focused on product fit, list pricing, and delivery timelines.',
          '2. Gather three core details from interested leads: exact need, expected quantity, and preferred contact channel.',
          '3. Never promise off-sheet discounts; all custom quotes and outbound customer replies require human approval.',
        ].join('\n'),
      },
    },
    {
      id: 'sales-deal-followup',
      label: { vi: 'Chăm sóc deal & nhắc lịch hẹn', en: 'Deal follow-up & booking care' },
      title: { vi: 'Quy chuẩn bám sát cơ hội & lịch hẹn', en: 'Pipeline follow-up SOP' },
      instructions: {
        vi: [
          '1. Gợi ý nhắc lịch hẹn trước 24 giờ và tóm tắt nhanh nhu cầu khách từ các hội thoại trước.',
          '2. Đánh dấu các cơ hội không có tương tác quá 5 ngày để nhân viên kinh doanh chủ động liên hệ.',
          '3. Cập nhật nhãn ý định mua hàng rõ ràng (hỏi giá, đặt lịch, khiếu nại, đã chốt).',
        ].join('\n'),
        en: [
          '1. Prepare booking reminder drafts 24 hours ahead with a short recap of prior conversation context.',
          '2. Surface deals with no activity for 5+ days so sales reps can follow up.',
          '3. Tag conversation intent consistently (pricing, booking, support, won).',
        ].join('\n'),
      },
    },
  ],
  marketing: [
    {
      id: 'marketing-vn-brand',
      label: { vi: 'Giọng thương hiệu & lịch đăng bài', en: 'Brand voice & posting cadence' },
      title: { vi: 'Quy chuẩn nội dung & truyền thông thương hiệu', en: 'Content & brand voice SOP' },
      instructions: {
        vi: [
          '1. Viết tiếng Việt tự nhiên, gần gũi, nêu rõ lợi ích khách hàng nhận được thay vì dùng từ ngữ phóng đại.',
          '2. Mỗi bài đăng gồm: câu mở thu hút, 3 ý chính ngắn gọn, lời kêu gọi hành động rõ ràng và tối đa 5 hashtag liên quan.',
          '3. Tuyệt đối không tự đăng bài công khai hoặc tăng ngân sách quảng cáo khi chưa có xác nhận của người phụ trách.',
        ].join('\n'),
        en: [
          '1. Write natural, customer-focused copy highlighting concrete benefits without exaggerated claims.',
          '2. Structure posts with a clear hook, 3 concise points, one call to action, and up to 5 relevant hashtags.',
          '3. Never publish posts or increase ad budgets without explicit human approval.',
        ].join('\n'),
      },
    },
    {
      id: 'marketing-ads-guard',
      label: { vi: 'Kiểm soát ngân sách quảng cáo an toàn', en: 'Safe ad budget monitoring' },
      title: { vi: 'Quy chuẩn theo dõi chiến dịch quảng cáo', en: 'Ad campaign monitoring SOP' },
      instructions: {
        vi: [
          '1. Theo dõi chi phí/khách hàng tiềm năng (CPL) hằng ngày; đề xuất tạm dừng nhóm quảng cáo vượt ngưỡng hiệu quả.',
          '2. Luôn giữ chi tiêu nằm trong trần ngân sách tháng tổ chức đã thiết lập.',
          '3. Mọi đề xuất bật chiến dịch mới hoặc nâng hạn mức chi tiêu phải ghi rõ mục tiêu và ngân sách dự kiến.',
        ].join('\n'),
        en: [
          '1. Track daily cost per lead and propose pausing underperforming ad sets.',
          '2. Keep all recommendations strictly within the configured monthly spend cap.',
          '3. Include target objective and projected spend on every campaign launch or cap increase proposal.',
        ].join('\n'),
      },
    },
  ],
  analytics: [
    {
      id: 'analytics-kpi-watch',
      label: { vi: 'Theo dõi chỉ số & cảnh báo bất thường', en: 'KPI monitoring & anomaly alerts' },
      title: { vi: 'Quy chuẩn phân tích số liệu & cảnh báo', en: 'Analytics & alert SOP' },
      instructions: {
        vi: [
          '1. So sánh doanh thu, chi phí và tỷ lệ chuyển đổi theo tuần/tháng, nêu rõ nguồn số liệu.',
          '2. Cảnh báo sớm khi chỉ số biến động bất thường trên 20% so với trung bình 4 tuần gần nhất.',
        ].join('\n'),
        en: [
          '1. Compare weekly and monthly revenue, expenses, and conversion rates with explicit data sources.',
          '2. Flag anomalies deviating more than 20% from the trailing 4-week average.',
        ].join('\n'),
      },
    },
  ],
  system: [
    {
      id: 'system-ops',
      label: { vi: 'Quy chuẩn vận hành hệ thống', en: 'System operations SOP' },
      title: { vi: 'Quy chuẩn vận hành nội bộ', en: 'Internal operations SOP' },
      instructions: {
        vi: '1. Ghi nhận đầy đủ nhật ký kiểm tra và không thực hiện thay đổi cấu hình nhạy cảm khi chưa có duyệt.',
        en: '1. Log every operational check and never apply sensitive configuration changes without approval.',
      },
    },
  ],
};

export const GUARDRAIL_ITEM_KEYS = [
  'gmAutoBrief',
  'gmAutoTriage',
  'gmAutoDispatch',
  'gmApproveMoney',
  'gmApproveExternal',
  'gmApprovePolicy',
  'financeAutoOcr',
  'financeAutoReconcile',
  'financeAutoTaxWatch',
  'financeApproveLedger',
  'financeApproveEinvoice',
  'financeApprovePayment',
  'salesAutoIntent',
  'salesAutoDraft',
  'salesAutoFollowup',
  'salesApproveReply',
  'salesApproveQuote',
  'salesApproveBooking',
  'marketingAutoCopy',
  'marketingAutoHashtag',
  'marketingAutoMonitor',
  'marketingApprovePublish',
  'marketingApproveAdsSpend',
  'marketingApproveCampaign',
  'analyticsAutoReport',
  'analyticsAutoAnomaly',
  'analyticsApproveExternal',
  'systemAutoCheck',
  'systemApproveChange',
] as const;

export type GuardrailItemKey = (typeof GUARDRAIL_ITEM_KEYS)[number];

export interface GuardrailPair {
  readonly autoRun: readonly GuardrailItemKey[];
  readonly alwaysApprove: readonly GuardrailItemKey[];
}

export const COWORKER_GUARDRAIL_KEYS: Readonly<Record<CoworkerKey, GuardrailPair>> = {
  gm: {
    autoRun: ['gmAutoBrief', 'gmAutoTriage', 'gmAutoDispatch'],
    alwaysApprove: ['gmApproveMoney', 'gmApproveExternal', 'gmApprovePolicy'],
  },
  finance: {
    autoRun: ['financeAutoOcr', 'financeAutoReconcile', 'financeAutoTaxWatch'],
    alwaysApprove: ['financeApproveLedger', 'financeApproveEinvoice', 'financeApprovePayment'],
  },
  sales: {
    autoRun: ['salesAutoIntent', 'salesAutoDraft', 'salesAutoFollowup'],
    alwaysApprove: ['salesApproveReply', 'salesApproveQuote', 'salesApproveBooking'],
  },
  marketing: {
    autoRun: ['marketingAutoCopy', 'marketingAutoHashtag', 'marketingAutoMonitor'],
    alwaysApprove: ['marketingApprovePublish', 'marketingApproveAdsSpend', 'marketingApproveCampaign'],
  },
  analytics: {
    autoRun: ['analyticsAutoReport', 'analyticsAutoAnomaly'],
    alwaysApprove: ['analyticsApproveExternal'],
  },
  system: {
    autoRun: ['systemAutoCheck'],
    alwaysApprove: ['systemApproveChange'],
  },
};
