// SPDX-License-Identifier: AGPL-3.0-only
import {
  EMAIL_TEMPLATE_SLOTS,
  type EmailBlock,
  type EmailTemplateLocale,
  type EmailTemplateSlot,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { resolveEmailDefaultPublicUrl } from './locale.ts';

export interface BuiltinTemplateSpec {
  slot: EmailTemplateSlot;
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

type LocalizedDefault = {
  vi: Omit<BuiltinTemplateSpec, 'slot' | 'locale'>;
  en: Omit<BuiltinTemplateSpec, 'slot' | 'locale'>;
};

const SLOT_DEFAULTS: Record<EmailTemplateSlot, LocalizedDefault> = {
  'kernel.member.invite': {
    vi: {
      subject: 'Lời mời tham gia {{org_name}} trên {{brand_name}}',
      preheader: 'Bạn được mời tham gia tổ chức {{org_name}} trên {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Lời mời tham gia {{org_name}}' },
        { type: 'text', text: 'Xin chào,\n\n{{inviter}} mời bạn tham gia tổ chức "{{org_name}}" trên {{brand_name}} với vai trò {{role_label}}.' },
        { type: 'button', label: 'Xem và chấp nhận lời mời', url: '{{accept_url}}' },
        { type: 'text', tone: 'muted', text: 'Nếu nút không mở được, hãy dán liên kết này vào trình duyệt:\n{{accept_url}}' },
        { type: 'text', text: 'Hãy đăng nhập hoặc tạo tài khoản bằng đúng địa chỉ email này ({{recipient_email}}); lời mời chỉ dành cho email được mời. Nếu chưa có tài khoản, hãy tạo tài khoản sau khi mở liên kết này, trên cùng thiết bị.\nLiên kết dùng được một lần và hết hạn lúc {{expires_at}}.' },
        { type: 'footer', text: 'Nếu bạn không mong đợi lời mời này, hãy bỏ qua email. Bạn chỉ vào tổ chức khi tự chấp nhận lời mời.' },
      ],
    },
    en: {
      subject: 'Invitation to join {{org_name}} on {{brand_name}}',
      preheader: 'You have been invited to join {{org_name}} on {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Invitation to join {{org_name}}' },
        { type: 'text', text: 'Hello,\n\n{{inviter}} invited you to join {{org_name}} on {{brand_name}} as {{role_label}}.' },
        { type: 'button', label: 'View and accept invitation', url: '{{accept_url}}' },
        { type: 'text', tone: 'muted', text: 'If the button does not open, paste this link into your browser:\n{{accept_url}}' },
        { type: 'text', text: 'Sign in or create an account with this exact email address ({{recipient_email}}). This invitation is valid once and expires at {{expires_at}}.' },
        { type: 'footer', text: 'If you did not expect this invitation, you can ignore this email.' },
      ],
    },
  },
  'kernel.today_mail': {
    vi: {
      subject: '[{{org_name}}] Việc cần bạn hôm nay ({{digest_date}})',
      preheader: 'Có {{pending_count}} việc đang chờ xử lý trên {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Hôm nay cần bạn tại {{org_name}}' },
        { type: 'text', text: 'Hiện có {{pending_count}} mục đang chờ bạn xem hoặc duyệt trong ngày {{digest_date}}.' },
        { type: 'button', label: 'Mở {{brand_name}}', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Needs your attention today ({{digest_date}})',
      preheader: '{{pending_count}} items waiting for you on {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Today for {{org_name}}' },
        { type: 'text', text: 'You have {{pending_count}} items waiting for review on {{digest_date}}.' },
        { type: 'button', label: 'Open {{brand_name}}', url: '{{app_url}}' },
      ],
    },
  },
  'kernel.proposal.reminder': {
    vi: {
      subject: '[{{org_name}}] Đề xuất chờ duyệt: {{proposal_title}}',
      preheader: 'Có {{pending_count}} đề xuất đang chờ phản hồi.',
      blocks: [
        { type: 'heading', level: 2, text: 'Đề xuất đang chờ duyệt' },
        { type: 'text', text: 'Đề xuất "{{proposal_title}}" trong {{org_name}} đang chờ xử lý ({{pending_count}} đề xuất đang mở).' },
        { type: 'button', label: 'Xem đề xuất', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Approval waiting: {{proposal_title}}',
      preheader: '{{pending_count}} pending proposals in {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Proposal awaiting approval' },
        { type: 'text', text: '"{{proposal_title}}" in {{org_name}} is waiting for review ({{pending_count}} pending).' },
        { type: 'button', label: 'Review proposal', url: '{{app_url}}' },
      ],
    },
  },
  'kernel.usage.deferred': {
    vi: {
      subject: '[{{org_name}}] Thông báo giới hạn sử dụng: {{limit_name}}',
      preheader: 'Một số tác vụ tự động đang được tạm hoãn tại {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Tạm hoãn do chạm ngưỡng {{limit_name}}' },
        { type: 'text', text: 'Tổ chức {{org_name}} vừa chạm giới hạn {{limit_name}}. Một số tác vụ sẽ tự tiếp tục khi sang chu kỳ mới.' },
        { type: 'button', label: 'Kiểm tra cài đặt', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Usage limit notice: {{limit_name}}',
      preheader: 'Some background tasks are deferred in {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Deferred at {{limit_name}} limit' },
        { type: 'text', text: '{{org_name}} reached the {{limit_name}} threshold. Queued work resumes in the next window.' },
        { type: 'button', label: 'Open settings', url: '{{app_url}}' },
      ],
    },
  },
  'kernel.conversation_reply': {
    vi: {
      subject: '[{{org_name}}] Phản hồi mới từ {{sender_name}}',
      preheader: '{{sender_name}} vừa gửi phản hồi qua {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Phản hồi từ {{sender_name}}' },
        { type: 'text', text: '{{reply_text}}' },
        { type: 'button', label: 'Mở hộp thư', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] New reply from {{sender_name}}',
      preheader: '{{sender_name}} sent a reply via {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Reply from {{sender_name}}' },
        { type: 'text', text: '{{reply_text}}' },
        { type: 'button', label: 'Open inbox', url: '{{app_url}}' },
      ],
    },
  },
  'finance.missing_invoices': {
    vi: {
      subject: '[{{org_name}}] Nhắc bổ sung {{missing_count}} hóa đơn kỳ {{period_label}}',
      preheader: 'Cần {{missing_count}} hóa đơn đầu vào cho kỳ {{period_label}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Thiếu {{missing_count}} hóa đơn mua vào' },
        { type: 'text', text: '{{org_name}} đang thiếu {{missing_count}} hóa đơn cho kỳ {{period_label}}.' },
        { type: 'button', label: 'Tải hóa đơn lên', url: '{{portal_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] {{missing_count}} missing invoices for {{period_label}}',
      preheader: '{{missing_count}} purchase invoices needed for {{period_label}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Missing purchase invoices' },
        { type: 'text', text: '{{org_name}} still needs {{missing_count}} invoices for {{period_label}}.' },
        { type: 'button', label: 'Upload invoices', url: '{{portal_url}}' },
      ],
    },
  },
  'finance.payment_reminder': {
    vi: {
      subject: '[{{org_name}}] Nhắc thanh toán hóa đơn {{invoice_number}}',
      preheader: 'Số tiền {{amount_due}}, hạn thanh toán {{due_date}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Nhắc thanh toán hóa đơn {{invoice_number}}' },
        { type: 'text', text: 'Kính gửi {{customer_name}},\n\nHóa đơn {{invoice_number}} với số tiền {{amount_due}} có hạn thanh toán {{due_date}}.' },
        { type: 'button', label: 'Xem chi tiết thanh toán', url: '{{payment_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Payment reminder for invoice {{invoice_number}}',
      preheader: 'Amount due {{amount_due}}, due on {{due_date}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Payment reminder: {{invoice_number}}' },
        { type: 'text', text: 'Hello {{customer_name}},\n\nInvoice {{invoice_number}} for {{amount_due}} was due on {{due_date}}.' },
        { type: 'button', label: 'View payment details', url: '{{payment_url}}' },
      ],
    },
  },
  'finance.einvoice_notice': {
    vi: {
      subject: '[{{org_name}}] Thông báo hóa đơn điện tử {{invoice_number}}',
      preheader: 'Thông báo sai sót không trọng yếu cho hóa đơn {{invoice_number}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Thông báo hóa đơn {{invoice_number}}' },
        { type: 'text', text: 'Kính gửi {{customer_name}},\n\n{{org_name}} thông báo cập nhật cho hóa đơn {{invoice_number}}: {{notice_reason}}.' },
      ],
    },
    en: {
      subject: '[{{org_name}}] E-invoice notice for {{invoice_number}}',
      preheader: 'Notice regarding invoice {{invoice_number}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'E-invoice notice: {{invoice_number}}' },
        { type: 'text', text: 'Hello {{customer_name}},\n\n{{org_name}} is notifying you regarding invoice {{invoice_number}}: {{notice_reason}}.' },
      ],
    },
  },
  'crm.booking': {
    vi: {
      subject: '[{{org_name}}] Xác nhận lịch hẹn: {{event_title}}',
      preheader: 'Lịch hẹn lúc {{starts_at}} với {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: '{{event_title}}' },
        { type: 'text', text: 'Xin chào {{guest_name}},\n\nLịch hẹn của bạn với {{org_name}} được xác nhận vào lúc {{starts_at}}.' },
        { type: 'button', label: 'Quản lý lịch hẹn', url: '{{booking_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Booking confirmation: {{event_title}}',
      preheader: 'Scheduled for {{starts_at}} with {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: '{{event_title}}' },
        { type: 'text', text: 'Hello {{guest_name}},\n\nYour booking with {{org_name}} is confirmed for {{starts_at}}.' },
        { type: 'button', label: 'Manage booking', url: '{{booking_url}}' },
      ],
    },
  },
  'crm.quote': {
    vi: {
      subject: '[{{org_name}}] Báo giá {{quote_number}} gửi {{customer_name}}',
      preheader: 'Tổng giá trị {{total_amount}} từ {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Báo giá {{quote_number}}' },
        { type: 'text', text: 'Kính gửi {{customer_name}},\n\n{{org_name}} gửi bạn báo giá {{quote_number}} với tổng giá trị {{total_amount}}.' },
        { type: 'button', label: 'Xem báo giá', url: '{{quote_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Quote {{quote_number}} for {{customer_name}}',
      preheader: 'Total amount {{total_amount}} from {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Quote {{quote_number}}' },
        { type: 'text', text: 'Hello {{customer_name}},\n\nPlease find quote {{quote_number}} from {{org_name}} totaling {{total_amount}}.' },
        { type: 'button', label: 'View quote', url: '{{quote_url}}' },
      ],
    },
  },
  'meetings.followup': {
    vi: {
      subject: '[{{org_name}}] Tổng kết cuộc họp: {{meeting_title}}',
      preheader: 'Có {{action_count}} đầu việc từ cuộc họp {{meeting_title}}.',
      blocks: [
        { type: 'heading', level: 2, text: '{{meeting_title}}' },
        { type: 'text', text: 'Biên bản và {{action_count}} đầu việc sau cuộc họp tại {{org_name}} đã sẵn sàng.' },
        { type: 'button', label: 'Xem biên bản', url: '{{summary_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Meeting follow-up: {{meeting_title}}',
      preheader: '{{action_count}} action items from {{meeting_title}}.',
      blocks: [
        { type: 'heading', level: 2, text: '{{meeting_title}}' },
        { type: 'text', text: 'The published summary and {{action_count}} action items from {{org_name}} are ready.' },
        { type: 'button', label: 'View summary', url: '{{summary_url}}' },
      ],
    },
  },
  'meetings.summary_ready': {
    vi: {
      subject: '[{{org_name}}] Bản nháp biên bản cuộc họp đã sẵn sàng',
      preheader: 'Mở {{brand_name}} để kiểm tra và xuất bản biên bản.',
      blocks: [
        { type: 'heading', level: 2, text: 'Biên bản nháp đã sẵn sàng' },
        { type: 'text', text: 'Một cuộc họp tại {{org_name}} đã có bản nháp biên bản chờ bạn duyệt.' },
        { type: 'button', label: 'Mở biên bản', url: '{{summary_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Meeting draft summary is ready',
      preheader: 'Open {{brand_name}} to review and publish the summary.',
      blocks: [
        { type: 'heading', level: 2, text: 'Draft summary ready' },
        { type: 'text', text: 'A meeting summary draft in {{org_name}} is ready for review.' },
        { type: 'button', label: 'Open summary', url: '{{summary_url}}' },
      ],
    },
  },
  'meetings.tracker_alert': {
    vi: {
      subject: '[{{org_name}}] Cảnh báo từ khóa cuộc họp ({{match_count}})',
      preheader: 'Phát hiện {{match_count}} lần nhắc đến từ khóa theo dõi.',
      blocks: [
        { type: 'heading', level: 2, text: 'Cảnh báo từ khóa cuộc họp' },
        { type: 'text', text: 'Hệ thống ghi nhận {{match_count}} từ khóa theo dõi trong cuộc họp tại {{org_name}}.' },
        { type: 'button', label: 'Xem chi tiết', url: '{{alert_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Meeting tracker alert ({{match_count}})',
      preheader: '{{match_count}} tracked terms matched in a meeting.',
      blocks: [
        { type: 'heading', level: 2, text: 'Meeting tracker alert' },
        { type: 'text', text: 'Detected {{match_count}} tracked term matches in {{org_name}}.' },
        { type: 'button', label: 'View alert', url: '{{alert_url}}' },
      ],
    },
  },
  'meetings.morning': {
    vi: {
      subject: '[{{org_name}}] Hôm nay có {{meeting_count}} cuộc họp',
      preheader: 'Lịch họp hôm nay của bạn tại {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Lịch họp hôm nay' },
        { type: 'text', text: 'Bạn có {{meeting_count}} cuộc họp hôm nay tại {{org_name}}.' },
        { type: 'button', label: 'Mở danh sách cuộc họp', url: '{{meetings_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] {{meeting_count}} meetings today',
      preheader: 'Your meeting schedule today at {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Today at {{org_name}}' },
        { type: 'text', text: 'You have {{meeting_count}} meetings scheduled today.' },
        { type: 'button', label: 'Open meetings', url: '{{meetings_url}}' },
      ],
    },
  },
  'meetings.weekly': {
    vi: {
      subject: '[{{org_name}}] Tuần này có {{meeting_count}} cuộc họp',
      preheader: 'Tổng quan lịch họp tuần tại {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Tổng quan cuộc họp tuần' },
        { type: 'text', text: 'Tuần này tổ chức {{org_name}} có {{meeting_count}} cuộc họp.' },
        { type: 'button', label: 'Xem lịch tuần', url: '{{meetings_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] {{meeting_count}} meetings this week',
      preheader: 'Weekly meeting overview at {{org_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Weekly meetings' },
        { type: 'text', text: '{{org_name}} has {{meeting_count}} meetings this week.' },
        { type: 'button', label: 'View schedule', url: '{{meetings_url}}' },
      ],
    },
  },
  'projects.weekly_status': {
    vi: {
      subject: '[{{org_name}}] Báo cáo tuần dự án {{project_name}}',
      preheader: '{{status_summary}}',
      blocks: [
        { type: 'heading', level: 2, text: 'Cập nhật dự án {{project_name}}' },
        { type: 'text', text: '{{status_summary}}' },
        { type: 'button', label: 'Mở dự án', url: '{{project_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Weekly update: {{project_name}}',
      preheader: '{{status_summary}}',
      blocks: [
        { type: 'heading', level: 2, text: 'Project update: {{project_name}}' },
        { type: 'text', text: '{{status_summary}}' },
        { type: 'button', label: 'Open project', url: '{{project_url}}' },
      ],
    },
  },
  'projects.roadmap_otp': {
    vi: {
      subject: '[{{org_name}}] Mã xác thực lộ trình sản phẩm: {{otp_code}}',
      preheader: 'Mã có hiệu lực trong {{expires_minutes}} phút.',
      blocks: [
        { type: 'heading', level: 2, text: 'Mã xác thực của bạn: {{otp_code}}' },
        { type: 'text', text: 'Nhập mã {{otp_code}} để xác nhận trên trang lộ trình của {{org_name}}. Mã hết hạn sau {{expires_minutes}} phút.' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Roadmap verification code: {{otp_code}}',
      preheader: 'Valid for {{expires_minutes}} minutes.',
      blocks: [
        { type: 'heading', level: 2, text: 'Your code: {{otp_code}}' },
        { type: 'text', text: 'Enter {{otp_code}} on the {{org_name}} roadmap page. It expires in {{expires_minutes}} minutes.' },
      ],
    },
  },
  'projects.roadmap_shipped': {
    vi: {
      subject: '[{{org_name}}] Đã phát hành: {{feature_title}}',
      preheader: 'Tính năng bạn quan tâm trên lộ trình đã hoàn thành.',
      blocks: [
        { type: 'heading', level: 2, text: 'Đã phát hành: {{feature_title}}' },
        { type: 'text', text: '{{org_name}} vừa hoàn thành mục "{{feature_title}}" mà bạn đã theo dõi.' },
        { type: 'button', label: 'Xem chi tiết', url: '{{roadmap_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Shipped: {{feature_title}}',
      preheader: 'A feature you followed is now live.',
      blocks: [
        { type: 'heading', level: 2, text: 'Shipped: {{feature_title}}' },
        { type: 'text', text: '{{org_name}} has shipped "{{feature_title}}".' },
        { type: 'button', label: 'View changelog', url: '{{roadmap_url}}' },
      ],
    },
  },
  'sign.invite': {
    vi: {
      subject: '[{{org_name}}] Mời ký tài liệu: {{document_title}}',
      preheader: '{{sender_name}} mời bạn ký tài liệu trên {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Yêu cầu ký: {{document_title}}' },
        { type: 'text', text: '{{sender_name}} tại {{org_name}} mời bạn xem và ký tài liệu "{{document_title}}".' },
        { type: 'button', label: 'Mở tài liệu để ký', url: '{{sign_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Signature requested: {{document_title}}',
      preheader: '{{sender_name}} sent a document to sign via {{brand_name}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Please sign: {{document_title}}' },
        { type: 'text', text: '{{sender_name}} at {{org_name}} requested your signature on "{{document_title}}".' },
        { type: 'button', label: 'Review and sign', url: '{{sign_url}}' },
      ],
    },
  },
  'sign.remind': {
    vi: {
      subject: '[{{org_name}}] Nhắc ký tài liệu: {{document_title}}',
      preheader: 'Tài liệu từ {{sender_name}} đang chờ chữ ký của bạn.',
      blocks: [
        { type: 'heading', level: 2, text: 'Nhắc ký: {{document_title}}' },
        { type: 'text', text: 'Tài liệu "{{document_title}}" từ {{sender_name}} tại {{org_name}} vẫn đang chờ chữ ký của bạn.' },
        { type: 'button', label: 'Ký ngay', url: '{{sign_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Reminder to sign: {{document_title}}',
      preheader: 'Document from {{sender_name}} is waiting for your signature.',
      blocks: [
        { type: 'heading', level: 2, text: 'Reminder: {{document_title}}' },
        { type: 'text', text: '"{{document_title}}" from {{sender_name}} at {{org_name}} is still waiting for your signature.' },
        { type: 'button', label: 'Sign document', url: '{{sign_url}}' },
      ],
    },
  },
  'sign.otp': {
    vi: {
      subject: '[{{org_name}}] Mã OTP ký tài liệu: {{otp_code}}',
      preheader: 'Hiệu lực trong {{expires_minutes}} phút.',
      blocks: [
        { type: 'heading', level: 2, text: 'Mã OTP ký tài liệu: {{otp_code}}' },
        { type: 'text', text: 'Dùng mã {{otp_code}} để xác thực khi ký tài liệu của {{org_name}}. Hết hạn sau {{expires_minutes}} phút.' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Signing OTP code: {{otp_code}}',
      preheader: 'Valid for {{expires_minutes}} minutes.',
      blocks: [
        { type: 'heading', level: 2, text: 'Signing OTP: {{otp_code}}' },
        { type: 'text', text: 'Use code {{otp_code}} to verify your signature for {{org_name}}. Expires in {{expires_minutes}} minutes.' },
      ],
    },
  },
  'sign.direct_otp': {
    vi: {
      subject: '[{{org_name}}] Mã OTP xác thực ký trực tiếp: {{otp_code}}',
      preheader: 'Hiệu lực trong {{expires_minutes}} phút.',
      blocks: [
        { type: 'heading', level: 2, text: 'Mã OTP: {{otp_code}}' },
        { type: 'text', text: 'Nhập mã {{otp_code}} để mở biểu mẫu ký của {{org_name}}. Mã hết hạn sau {{expires_minutes}} phút.' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Direct signing OTP: {{otp_code}}',
      preheader: 'Valid for {{expires_minutes}} minutes.',
      blocks: [
        { type: 'heading', level: 2, text: 'OTP code: {{otp_code}}' },
        { type: 'text', text: 'Enter code {{otp_code}} to open the signing link from {{org_name}}. Expires in {{expires_minutes}} minutes.' },
      ],
    },
  },
  'sign.completed': {
    vi: {
      subject: '[{{org_name}}] Hoàn tất ký tài liệu: {{document_title}}',
      preheader: 'Tất cả các bên đã ký xong {{document_title}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Đã hoàn tất ký: {{document_title}}' },
        { type: 'text', text: 'Tài liệu "{{document_title}}" tại {{org_name}} đã được tất cả các bên ký hoàn chỉnh.' },
        { type: 'button', label: 'Tải tài liệu đã ký', url: '{{document_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Completed: {{document_title}}',
      preheader: 'All parties signed {{document_title}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Completed: {{document_title}}' },
        { type: 'text', text: 'All parties have signed "{{document_title}}" from {{org_name}}.' },
        { type: 'button', label: 'View signed document', url: '{{document_url}}' },
      ],
    },
  },
  'sign.delegated': {
    vi: {
      subject: '[{{org_name}}] Ủy quyền ký tài liệu: {{document_title}}',
      preheader: 'Tài liệu đã được chuyển cho {{delegate_name}} ký thay.',
      blocks: [
        { type: 'heading', level: 2, text: 'Ủy quyền ký: {{document_title}}' },
        { type: 'text', text: '{{delegate_name}} được ủy quyền ký tài liệu "{{document_title}}" tại {{org_name}}.' },
        { type: 'button', label: 'Mở tài liệu', url: '{{sign_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Delegated signing: {{document_title}}',
      preheader: 'Assigned to {{delegate_name}} for {{document_title}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Delegated signing: {{document_title}}' },
        { type: 'text', text: '{{delegate_name}} has been delegated to sign "{{document_title}}" at {{org_name}}.' },
        { type: 'button', label: 'Open document', url: '{{sign_url}}' },
      ],
    },
  },
  'social.report': {
    vi: {
      subject: '[{{org_name}}] Báo cáo hiệu quả truyền thông {{period_label}}',
      preheader: 'Báo cáo định kỳ từ {{org_name}} đã sẵn sàng.',
      blocks: [
        { type: 'heading', level: 2, text: 'Báo cáo kỳ {{period_label}}' },
        { type: 'text', text: 'Báo cáo hiệu quả truyền thông của {{org_name}} cho kỳ {{period_label}} đã được tổng hợp.' },
        { type: 'button', label: 'Xem báo cáo', url: '{{report_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Social performance report ({{period_label}})',
      preheader: 'Your scheduled report from {{org_name}} is ready.',
      blocks: [
        { type: 'heading', level: 2, text: 'Report for {{period_label}}' },
        { type: 'text', text: 'The {{period_label}} performance report for {{org_name}} is ready to view.' },
        { type: 'button', label: 'View report', url: '{{report_url}}' },
      ],
    },
  },
  'social.notification': {
    vi: {
      subject: '[{{org_name}}] Thông báo Social cần bạn xử lý',
      preheader: '{{summary_text}}',
      blocks: [
        { type: 'heading', level: 2, text: 'Thông báo Social tại {{org_name}}' },
        { type: 'text', text: '{{summary_text}}' },
        { type: 'button', label: 'Mở {{brand_name}}', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Social action needed',
      preheader: '{{summary_text}}',
      blocks: [
        { type: 'heading', level: 2, text: 'Social update for {{org_name}}' },
        { type: 'text', text: '{{summary_text}}' },
        { type: 'button', label: 'Open {{brand_name}}', url: '{{app_url}}' },
      ],
    },
  },
  'social.digest': {
    vi: {
      subject: '[{{org_name}}] Tóm tắt tuần Social ({{period_label}})',
      preheader: 'Tổng hợp hoạt động truyền thông tuần {{period_label}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Tóm tắt tuần {{period_label}}' },
        { type: 'text', text: 'Bản tóm tắt hoạt động tuần {{period_label}} của {{org_name}} đã sẵn sàng.' },
        { type: 'button', label: 'Mở bảng điều khiển', url: '{{app_url}}' },
      ],
    },
    en: {
      subject: '[{{org_name}}] Weekly Social digest ({{period_label}})',
      preheader: 'Weekly Social summary for {{period_label}}.',
      blocks: [
        { type: 'heading', level: 2, text: 'Weekly digest ({{period_label}})' },
        { type: 'text', text: 'Your {{period_label}} summary for {{org_name}} is ready.' },
        { type: 'button', label: 'Open workspace', url: '{{app_url}}' },
      ],
    },
  },
};

export function builtinTemplateFor(slot: EmailTemplateSlot, locale: EmailTemplateLocale): BuiltinTemplateSpec {
  const entry = SLOT_DEFAULTS[slot][locale];
  return {
    slot,
    locale,
    subject: entry.subject,
    preheader: entry.preheader,
    blocks: structuredClone(entry.blocks),
  };
}

export function allBuiltinTemplates(): BuiltinTemplateSpec[] {
  const list: BuiltinTemplateSpec[] = [];
  for (const slot of EMAIL_TEMPLATE_SLOTS) {
    list.push(builtinTemplateFor(slot, 'vi'));
    list.push(builtinTemplateFor(slot, 'en'));
  }
  return list;
}

export interface SampleMergeFieldOptions {
  locale?: EmailTemplateLocale | undefined;
  localizationPack?: LocalizationPack | undefined;
}

export function sampleMergeFields(
  orgName: string,
  brandName: string,
  publicUrl?: string | null,
  options?: SampleMergeFieldOptions,
): Record<string, string> {
  const base = resolveEmailDefaultPublicUrl({
    explicitPublicUrl: publicUrl,
    localizationPack: options?.localizationPack,
  });
  const useGlobalEnglish =
    options?.locale === 'en' ||
    (options?.locale === undefined && options?.localizationPack === 'global');
  if (useGlobalEnglish) {
    return {
      org_name: orgName,
      brand_name: brandName,
      inviter: 'Alex Morgan (alex@example.test)',
      role_label: 'admin',
      accept_url: `${base}/-/invite#sample-preview`,
      recipient_email: 'customer@example.test',
      recipient_name: 'Alex Morgan',
      expires_at: '2026-10-22 16:30 UTC',
      app_url: base,
      pending_count: '3',
      digest_date: '2026-10-22',
      proposal_title: 'November budget approval',
      limit_name: 'daily emails',
      sender_name: 'Support Team',
      reply_text: 'Thank you for reaching out. We have updated your order.',
      period_label: '10/2026',
      missing_count: '4',
      portal_url: `${base}/finance`,
      customer_name: 'Acme Co.',
      invoice_number: 'INV-2026-0142',
      amount_due: '$1,250',
      due_date: '2026-10-30',
      payment_url: `${base}/finance`,
      notice_reason: 'Updated billing address',
      guest_name: 'Jordan Lee',
      event_title: '30-minute product consultation',
      starts_at: '2026-10-25 09:30 UTC',
      booking_url: `${base}/crm`,
      quote_number: 'QT-2026-088',
      total_amount: '$4,500',
      quote_url: `${base}/crm`,
      meeting_title: 'Week 43 team sync',
      summary_url: `${base}/meetings`,
      action_count: '5',
      alert_url: `${base}/meetings`,
      match_count: '2',
      meeting_count: '4',
      meetings_url: `${base}/meetings`,
      project_name: 'Ludy Email Launch',
      status_summary: 'Completed 8/10 milestones on schedule.',
      project_url: `${base}/projects`,
      otp_code: '482910',
      expires_minutes: '10',
      feature_title: 'Block email templates',
      roadmap_url: `${base}/projects`,
      document_title: 'Service Agreement 2026',
      sign_url: `${base}/sign`,
      document_url: `${base}/sign`,
      delegate_name: 'Sam Rivera',
      report_url: `${base}/social`,
      summary_text: '2 new comments awaiting review.',
      topic_name: 'Product Updates Newsletter',
      unsubscribe_url: `${base}/email/unsubscribe?sample=1`,
      preferences_url: `${base}/email/preferences?sample=1`,
    };
  }
  return {
    org_name: orgName,
    brand_name: brandName,
    inviter: 'Nguyễn Lan (lan@example.test)',
    role_label: 'quản trị',
    accept_url: `${base}/-/invite#sample-preview`,
    recipient_email: 'khach@example.test',
    recipient_name: 'Minh Anh',
    expires_at: '16:30 ngày 22/10/2026 (giờ Việt Nam)',
    app_url: base,
    pending_count: '3',
    digest_date: '22/10/2026',
    proposal_title: 'Phê duyệt ngân sách tháng 11',
    limit_name: 'email hàng ngày',
    sender_name: 'Đội ngũ hỗ trợ',
    reply_text: 'Cảm ơn bạn đã liên hệ. Chúng tôi đã cập nhật đơn hàng của bạn.',
    period_label: '10/2026',
    missing_count: '4',
    portal_url: `${base}/finance`,
    customer_name: 'Công ty Minh Phát',
    invoice_number: 'HD-2026-0142',
    amount_due: '12.500.000 VND',
    due_date: '30/10/2026',
    payment_url: `${base}/finance`,
    notice_reason: 'Điều chỉnh địa chỉ người mua',
    guest_name: 'Trần Bình',
    event_title: 'Tư vấn sản phẩm 30 phút',
    starts_at: '09:30, 25/10/2026',
    booking_url: `${base}/crm`,
    quote_number: 'BG-2026-088',
    total_amount: '45.000.000 VND',
    quote_url: `${base}/crm`,
    meeting_title: 'Họp giao ban tuần 43',
    summary_url: `${base}/meetings`,
    action_count: '5',
    alert_url: `${base}/meetings`,
    match_count: '2',
    meeting_count: '4',
    meetings_url: `${base}/meetings`,
    project_name: 'Ra mắt Ludy Email',
    status_summary: 'Hoàn thành 8/10 hạng mục đúng tiến độ.',
    project_url: `${base}/projects`,
    otp_code: '482910',
    expires_minutes: '10',
    feature_title: 'Mẫu email khối E4',
    roadmap_url: `${base}/projects`,
    document_title: 'Hợp đồng dịch vụ 2026',
    sign_url: `${base}/sign`,
    document_url: `${base}/sign`,
    delegate_name: 'Lê Hoàng',
    report_url: `${base}/social`,
    summary_text: 'Có 2 bình luận mới đang chờ duyệt.',
    topic_name: 'Bản tin cập nhật sản phẩm',
    unsubscribe_url: `${base}/email/unsubscribe?sample=1`,
    preferences_url: `${base}/email/preferences?sample=1`,
  };
}
