// SPDX-License-Identifier: AGPL-3.0-only
// Curated Vietnamese OPC/SME starter template catalog (45 one-click templates)
// for Ludy Flows (#13534, #13754, #13755, #13796, #13795, #13797, #13967, #13969, #14016, #14020, #14045, #14046, #14047, #14048, #14060, #14061, #14063, #14064, #14164, #14168, #14188, #14191, #14244, #14248, #14271, #14272, #14274, #14297, #14298, Refs #13365, docs/plan/ludy-flows.md §7).
import type {
  FlowConditions,
  FlowStep,
  FlowTemplateCategory,
  FlowTriggerEvent,
  FlowTriggerType,
} from '@ludy/kernel-contract';

export interface FlowTemplateDefaults {
  readonly channelId?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly builtinKey: string;
  readonly wonStageId?: string | null | undefined;
  readonly assigneeUserId?: string | null | undefined;
  readonly assigneePositionId?: string | null | undefined;
  readonly legalEntityId?: string | null | undefined;
}

export interface FlowTemplateSpec {
  readonly templateKey: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly descriptionVi: string;
  readonly descriptionEn: string;
  readonly category: FlowTemplateCategory;
  readonly triggerType: FlowTriggerType;
  readonly triggerEvent: FlowTriggerEvent;
  readonly triggerConfig: Readonly<Record<string, unknown>>;
  readonly conditions: FlowConditions;
  readonly requiredModules: readonly string[];
  readonly hasAiStep: boolean;
  readonly buildSteps: (defaults: FlowTemplateDefaults) => FlowStep[];
}

const EMPTY_CONDITIONS: FlowConditions = { combinator: 'and', rules: [] };
const DEAL_STALE_14D_SLUG = 'deal_stale_14d_followup';

export const FLOW_STARTER_TEMPLATES: readonly FlowTemplateSpec[] = [
  {
    templateKey: 'deal_won_handoff',
    titleVi: 'Chốt deal -> Mở dự án & nháp hóa đơn',
    titleEn: 'Deal won -> Project kickoff & invoice draft proposal',
    descriptionVi:
      'Khi chốt cơ hội bán hàng, tự động mở dự án triển khai, gửi thẻ bàn giao vào Messenger và tạo đề xuất nháp hóa đơn chờ kế toán duyệt.',
    descriptionEn:
      'When a deal is won, automatically create a delivery project, post a Messenger handoff card, and queue a sales e-invoice draft proposal for human approval.',
    category: 'sales_contracts',
    triggerType: 'event',
    triggerEvent: 'crm.deal.won',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['crm', 'finance', 'messenger', 'projects'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_project',
        kind: 'action',
        actionType: 'projects.flow.create_project_from_template',
        config: {
          builtinKey: d.builtinKey,
          name: 'Triển khai hợp đồng {{trigger.deal.id}}',
          language: 'vi',
        },
      },
      {
        id: 'post_handoff',
        kind: 'action',
        actionType: 'messenger.message.system_post',
        config: {
          ...(d.channelId ? { channelId: d.channelId } : {}),
          body: 'Đã chốt cơ hội {{trigger.deal.id}} ({{trigger.deal.amount}} {{trigger.deal.currency}}) và mở dự án triển khai mới.',
        },
      },
      {
        id: 'propose_invoice_draft',
        kind: 'action',
        actionType: 'finance.einvoice_draft.create_approved',
        config: {
          title: 'Tạo nháp hóa đơn bán hàng cho deal {{trigger.deal.id}}',
          payload: {
            dealId: '{{trigger.deal.id}}',
            partyId: '{{trigger.party.id}}',
            amount: '{{trigger.deal.amount}}',
            currency: '{{trigger.deal.currency}}',
            description: 'Doanh thu triển khai theo cơ hội {{trigger.deal.id}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'esign_signed_close_deposit',
    titleVi: 'Ký xong eSign -> Chốt CRM & nháp hóa đơn cọc',
    titleEn: 'eSign completed -> Update CRM & deposit invoice draft',
    descriptionVi:
      'Khi hợp đồng eSign hoàn tất chữ ký, tự động chuyển giai đoạn cơ hội CRM, báo chủ sở hữu và tạo đề xuất nháp hóa đơn đặt cọc chờ duyệt.',
    descriptionEn:
      'When an eSign envelope completes, move the linked CRM deal, notify the owner, and queue a deposit e-invoice draft proposal.',
    category: 'sales_contracts',
    triggerType: 'event',
    triggerEvent: 'sign.envelope.completed',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['crm', 'finance', 'sign'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'move_deal',
        kind: 'action',
        actionType: 'crm.flow.move_deal',
        when: {
          kind: 'rule',
          field: 'envelope.hasDeal',
          op: 'eq',
          value: true,
        },
        config: {
          dealId: '{{trigger.deal.id}}',
          ...(d.wonStageId ? { stageId: d.wonStageId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
      {
        id: 'propose_deposit_draft',
        kind: 'action',
        actionType: 'finance.einvoice_draft.create_approved',
        when: {
          kind: 'rule',
          field: 'envelope.hasDeposit',
          op: 'eq',
          value: true,
        },
        config: {
          title: 'Tạo nháp hóa đơn cọc cho hợp đồng {{trigger.envelope.id}}',
          payload: {
            envelopeId: '{{trigger.envelope.id}}',
            description: 'Tạm ứng / đặt cọc theo hợp đồng eSign {{trigger.envelope.id}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'esign_post_seal_handoff_task',
    titleVi: 'Hoàn tất ký eSign (không cọc) -> Tạo việc bàn giao & nhắc nội bộ',
    titleEn: 'eSign completed (non-deposit) -> Post-seal handoff task & notice',
    descriptionVi:
      'Khi hồ sơ eSign không mật và không gắn đặt cọc (NDA, MSA, hợp đồng dịch vụ, biên bản nghiệm thu) hoàn tất niêm phong, tự động tạo đầu việc bàn giao nội bộ (R1) và gửi thông báo chỉ kèm liên kết. Loại trừ nghiêm ngặt hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư; không gọi AI, không tự gửi và không tạo giao dịch tiền.',
    descriptionEn:
      'When a non-confidential, non-deposit eSign envelope (NDA, MSA, service agreement, acceptance memo) completes sealing, automatically create an R1 post-seal handoff task and send a link-only notice. Strictly excludes HR contracts, meeting minutes, and private retained envelopes; zero AI calls, zero outbound sends, and zero money movement.',
    category: 'sales_contracts',
    triggerType: 'event',
    triggerEvent: 'sign.envelope.completed',
    triggerConfig: {},
    conditions: {
      combinator: 'and',
      rules: [
        { kind: 'rule', field: 'envelope.hasDeposit', op: 'eq', value: false },
        { kind: 'rule', field: 'envelope.confidential', op: 'eq', value: false },
      ],
    },
    requiredModules: ['sign'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_post_seal_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Bàn giao sau khi ký xong hồ sơ eSign ({{trigger.envelope.sourceKind}})',
          description:
            'Hồ sơ eSign {{trigger.envelope.id}} (nguồn: {{trigger.envelope.sourceKind}}) đã hoàn tất niêm phong. Vui lòng mở Ludy eSign để kiểm tra bản niêm phong và thực hiện bước bàn giao tiếp theo. Không gọi AI, không tự động gửi email hay tin nhắn và không phát sinh giao dịch tiền.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'invoice_overdue_7d_reminder',
    titleVi: 'Hóa đơn quá hạn > 7 ngày -> Ly soạn nhắc nợ',
    titleEn: 'Overdue invoice > 7 days -> Draft payment reminder',
    descriptionVi:
      'Mỗi khi hóa đơn quá hạn từ 7 ngày trở lên, Ly soạn sẵn lời nhắc thanh toán lịch sự (có mẫu dự phòng khi tắt AI) và đưa vào Hộp duyệt.',
    descriptionEn:
      'When a sales invoice is overdue by 7 or more days, Ly drafts a polite payment reminder with deterministic fallback and queues an approval proposal.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.invoice.overdue',
    triggerConfig: { minOverdueDays: 7 },
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'invoice.overdueDays', op: 'gte', value: 7 }],
    },
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: () => [
      {
        id: 'draft_reminder',
        kind: 'ai',
        actionType: 'ai.draft',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          purpose: 'payment_reminder',
          includeSubject: true,
          instruction: 'Soạn lời nhắc thanh toán lịch sự bằng tiếng Việt cho hóa đơn đã quá hạn.',
        },
      },
      {
        id: 'propose_reminder',
        kind: 'action',
        actionType: 'finance.payment_reminder.send_approved',
        config: {
          title: 'Gửi nhắc thanh toán cho hóa đơn {{trigger.invoice.id}}',
          payload: {
            partyId: '{{trigger.party.id}}',
            legalEntityId: '{{trigger.invoice.legalEntityId}}',
            stage: 'overdue',
            subject: '{{steps.draft_reminder.subject}}',
            lead: '{{steps.draft_reminder.body}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'inbound_message_triage_reply',
    titleVi: 'Tin nhắn khách mới -> Phân loại, giao việc & nháp trả lời',
    titleEn: 'Inbound customer message -> Triage, assign & draft reply',
    descriptionVi:
      'Tự động phân loại chủ đề và mức độ khẩn của tin nhắn mới, ghi chú nội bộ, phân công người phụ trách và đề xuất câu trả lời chờ duyệt.',
    descriptionEn:
      'Classify inbound customer messages, attach an internal note, assign a teammate, and queue a drafted outbound reply proposal for review.',
    category: 'customer_care',
    triggerType: 'event',
    triggerEvent: 'kernel.conversation.inbound_recorded',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['crm'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'classify_inbound',
        kind: 'ai',
        actionType: 'ai.classify',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'sales',
          language: 'vi',
          allowedLabels: ['sales', 'support', 'billing', 'complaint', 'general'],
          fallbackLabel: 'general',
          instruction: 'Phân loại nhu cầu khách hàng và đánh giá mức độ khẩn cấp.',
        },
      },
      {
        id: 'draft_reply',
        kind: 'ai',
        actionType: 'ai.draft',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'sales',
          language: 'vi',
          purpose: 'inbound_reply',
          includeSubject: false,
          instruction: 'Soạn phản hồi ngắn gọn, lịch sự cho khách hàng.',
        },
      },
      {
        id: 'add_note',
        kind: 'action',
        actionType: 'kernel.flow.add_conversation_note',
        config: {
          conversationId: '{{trigger.conversation.id}}',
          body: 'Phân loại: {{steps.classify_inbound.label}} ({{steps.classify_inbound.urgency}}) - {{steps.classify_inbound.reason}}',
        },
      },
      {
        id: 'assign_teammate',
        kind: 'action',
        actionType: 'kernel.flow.assign_conversation',
        when: { kind: 'rule', field: 'conversation.isUnassigned', op: 'eq', value: true },
        config: {
          conversationId: '{{trigger.conversation.id}}',
          assigneeUserId: d.assigneeUserId ?? null,
        },
      },
      {
        id: 'propose_reply',
        kind: 'action',
        actionType: 'kernel.conversation.reply_approved',
        config: {
          title: 'Gửi phản hồi khách hàng cho hội thoại {{trigger.conversation.id}}',
          payload: {
            conversationId: '{{trigger.conversation.id}}',
            body: '{{steps.draft_reply.body}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'meeting_minutes_followup_tasks',
    titleVi: 'Xuất biên bản họp -> Tạo việc theo dõi & báo kênh',
    titleEn: 'Meeting minutes published -> Follow-up task & channel recap',
    descriptionVi:
      'Khi biên bản họp được phát hành, tự động tạo đầu việc theo dõi trên Teamwork và gửi bản tóm tắt lên kênh Messenger nội bộ.',
    descriptionEn:
      'When meeting minutes are published, automatically create a Teamwork follow-up task and post a recap card to Messenger.',
    category: 'operations_hr',
    triggerType: 'event',
    triggerEvent: 'meetings.minutes.published',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['meetings', 'messenger', 'projects'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_followup_task',
        kind: 'action',
        actionType: 'projects.flow.create_task',
        config: {
          ...(d.projectId ? { projectId: d.projectId } : {}),
          title: 'Theo dõi hành động sau cuộc họp {{trigger.meeting.id}}',
          description: 'Biên bản họp đã phát hành với {{trigger.meeting.actionItemCount}} mục hành động.',
        },
      },
      {
        id: 'post_recap',
        kind: 'action',
        actionType: 'messenger.message.system_post',
        config: {
          ...(d.channelId ? { channelId: d.channelId } : {}),
          body: 'Biên bản cuộc họp {{trigger.meeting.id}} đã được phát hành ({{trigger.meeting.actionItemCount}} mục hành động).',
        },
      },
    ],
  },
  {
    templateKey: 'hr_leave_calendar_block',
    titleVi: 'Duyệt nghỉ phép -> Chặn lịch nội bộ & báo trưởng nhóm',
    titleEn: 'HR leave approved -> Internal calendar OOO block & alert',
    descriptionVi:
      'Khi đơn nghỉ phép được duyệt hoàn tất, tự động chặn lịch vắng mặt nội bộ trên Lịch hợp nhất và thông báo cho quản lý.',
    descriptionEn:
      'When a leave request receives final approval, add an internal OOO block to the employee calendar and notify team leads.',
    category: 'operations_hr',
    triggerType: 'event',
    triggerEvent: 'hr.leave.approved',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: () => [
      {
        id: 'block_calendar',
        kind: 'action',
        actionType: 'kernel.calendar.leave_block_add',
        config: {
          title: 'Nghỉ phép đã duyệt ({{trigger.leave.kind}})',
          allDay: true,
        },
      },
      {
        id: 'notify_lead',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'quote_accepted_kickoff',
    titleVi: 'Khách duyệt báo giá -> Tạo việc triển khai & nháp hóa đơn',
    titleEn: 'Quote accepted -> Kickoff task & invoice draft proposal',
    descriptionVi:
      'Khi khách xác nhận báo giá (trực tiếp hoặc qua link công khai), tự động tạo việc triển khai, báo người phụ trách và tạo đề xuất nháp hóa đơn.',
    descriptionEn:
      'When a quote is accepted, create a kickoff task in Teamwork, notify the owner, and queue a sales e-invoice draft proposal.',
    category: 'sales_contracts',
    triggerType: 'event',
    triggerEvent: 'crm.quote.accepted',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['crm', 'finance', 'projects'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_kickoff',
        kind: 'action',
        actionType: 'projects.flow.create_task',
        config: {
          ...(d.projectId ? { projectId: d.projectId } : {}),
          title: 'Triển khai báo giá đã duyệt {{trigger.quote.id}}',
          description: 'Giá trị báo giá: {{trigger.quote.total}} {{trigger.quote.currency}}.',
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
      {
        id: 'propose_invoice_draft',
        kind: 'action',
        actionType: 'finance.einvoice_draft.create_approved',
        config: {
          title: 'Tạo nháp hóa đơn từ báo giá {{trigger.quote.id}}',
          payload: {
            quoteId: '{{trigger.quote.id}}',
            partyId: '{{trigger.party.id}}',
            amount: '{{trigger.quote.total}}',
            description: 'Doanh thu theo báo giá đã duyệt {{trigger.quote.id}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'payment_received_alert_voucher',
    titleVi: 'Tiền về tài khoản -> Báo nội bộ & liên kết phiếu thu',
    titleEn: 'Payment received -> Internal alert & receipt voucher fallback',
    descriptionVi:
      'Khi ghi nhận tiền về, tự động báo lên Messenger nội bộ và chỉ tạo đề xuất phiếu thu nếu hệ thống thu hộ chưa tạo sẵn đề xuất.',
    descriptionEn:
      'When a payment collection arrives, post an internal Messenger card and enqueue a receipt voucher proposal only when no proposal already exists.',
    category: 'finance_ar',
    triggerType: 'event',
    triggerEvent: 'finance.payment_collection.received',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance', 'messenger'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'notify_channel',
        kind: 'action',
        actionType: 'messenger.message.system_post',
        config: {
          ...(d.channelId ? { channelId: d.channelId } : {}),
          body: 'Tiền về tài khoản: {{trigger.collection.amount}} {{trigger.collection.currency}} (kênh {{trigger.collection.provider}}).',
        },
      },
      {
        id: 'propose_receipt_voucher',
        kind: 'action',
        actionType: 'finance.voucher.record',
        when: {
          kind: 'rule',
          field: 'collection.hasExistingProposal',
          op: 'eq',
          value: false,
        },
        config: {
          title: 'Đề xuất phiếu thu {{trigger.collection.amount}} {{trigger.collection.currency}}',
          payload: {
            type: 'bank_credit',
            cashAccount: '1121',
            eventId: '{{trigger.collection.eventId}}',
            intentId: '{{trigger.collection.intentId}}',
            date: '{{trigger.collection.paidDate}}',
            amount: '{{trigger.collection.amount}}',
            legalEntityId: '{{trigger.collection.legalEntityId}}',
            description:
              'Thu tiền tự động từ kênh {{trigger.collection.provider}} ({{trigger.collection.intentId}})',
          },
        },
      },
    ],
  },
  {
    templateKey: 'booking_scheduled_prep_brief',
    titleVi: 'Khách đặt lịch hẹn -> Tóm tắt chuẩn bị & tạo việc',
    titleEn: 'Booking scheduled -> Prep brief & tainted task',
    descriptionVi:
      'Khi khách đặt lịch hẹn mới, Dy tóm tắt nhanh thông tin chuẩn bị (có bản dự phòng khi tắt AI), tạo đầu việc chuẩn bị và gửi thẻ lên Messenger.',
    descriptionEn:
      'When a customer schedules a booking, summarize preparation facts, create a prep task marked tainted when AI-authored, and post an internal Messenger card.',
    category: 'customer_care',
    triggerType: 'event',
    triggerEvent: 'crm.booking.scheduled',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['crm', 'messenger'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_prep',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'sales',
          language: 'vi',
          instruction: 'Tóm tắt 2-3 câu ngắn gọn để chuẩn bị cho buổi hẹn với khách hàng.',
        },
      },
      {
        id: 'create_prep_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Chuẩn bị lịch hẹn {{trigger.booking.id}}',
          description: '{{steps.summarize_prep.summary}}',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'post_prep_card',
        kind: 'action',
        actionType: 'messenger.message.system_post',
        config: {
          ...(d.channelId ? { channelId: d.channelId } : {}),
          body: 'Chuẩn bị lịch hẹn {{trigger.booking.id}}: {{steps.summarize_prep.summary}}',
        },
      },
    ],
  },
  {
    templateKey: DEAL_STALE_14D_SLUG,
    titleVi: 'Cơ hội im lặng > 14 ngày -> Nhắc sale & nháp hỏi thăm',
    titleEn: 'Stale deal > 14 days -> Alert rep & draft follow-up',
    descriptionVi:
      'Quét cơ hội mở quá 14 ngày chưa có tương tác, báo người phụ trách và soạn sẵn tin nhắn hỏi thăm khách hàng đưa vào Hộp duyệt.',
    descriptionEn:
      'Detect open deals stale for 14 or more days, alert the owner, and draft a follow-up reply proposal for human approval.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'crm.deal.stale',
    triggerConfig: { minStaleDays: 14 },
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'deal.staleDays', op: 'gte', value: 14 }],
    },
    requiredModules: ['crm'],
    hasAiStep: true,
    buildSteps: () => [
      {
        id: 'draft_followup',
        kind: 'ai',
        actionType: 'ai.draft',
        when: { kind: 'rule', field: 'conversation.id', op: 'is_set' },
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'sales',
          language: 'vi',
          purpose: 'deal_followup',
          includeSubject: false,
          instruction: 'Soạn tin nhắn hỏi thăm ngắn gọn, lịch sự cho khách hàng đang tạm lắng.',
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
      {
        id: 'propose_followup',
        kind: 'action',
        actionType: 'kernel.conversation.reply_approved',
        when: { kind: 'rule', field: 'conversation.id', op: 'is_set' },
        config: {
          title: 'Gửi tin nhắn hỏi thăm cơ hội {{trigger.deal.id}}',
          payload: {
            conversationId: '{{trigger.conversation.id}}',
            body: '{{steps.draft_followup.body}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'project_budget_80pct_alert',
    titleVi: 'Dự án chạm 80% ngân sách -> Cảnh báo chủ doanh nghiệp',
    titleEn: 'Project budget >= 80% -> Executive alert',
    descriptionVi:
      'Khi chi phí dự án vượt ngưỡng 80% ngân sách, Vy tóm tắt số liệu cảnh báo, gửi thẻ lên kênh Messenger và thông báo ngay cho chủ doanh nghiệp.',
    descriptionEn:
      'When a project reaches 80% of budget, Vy summarizes cost metrics, posts a Messenger alert card, and notifies org owners.',
    category: 'operations_hr',
    triggerType: 'event',
    triggerEvent: 'projects.budget.threshold_crossed',
    triggerConfig: {},
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'budget.usedPercent', op: 'gte', value: 80 }],
    },
    requiredModules: ['messenger', 'projects'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_budget',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          instruction: 'Tóm tắt ngắn gọn tình trạng ngân sách dự án đã vượt ngưỡng cảnh báo.',
        },
      },
      {
        id: 'post_alert',
        kind: 'action',
        actionType: 'messenger.message.system_post',
        config: {
          ...(d.channelId ? { channelId: d.channelId } : {}),
          body: 'Cảnh báo ngân sách dự án {{trigger.budget.projectId}} ({{trigger.budget.usedPercent}}%): {{steps.summarize_budget.summary}}',
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'social_outperforming_boost_proposal',
    titleVi: 'Bài đăng tương tác tốt -> Đề xuất ngân sách chạy Ads',
    titleEn: 'Outperforming post -> Ad boost proposal',
    descriptionVi:
      'Khi bài đăng mạng xã hội có tương tác vượt trội, tự động báo chủ sở hữu và tạo đề xuất chạy quảng cáo chờ duyệt từng mục.',
    descriptionEn:
      'When a social post outperforms benchmarks, notify the owner and enqueue a single-approval ad boost launch proposal.',
    category: 'sales_contracts',
    triggerType: 'event',
    triggerEvent: 'social.variant.outperforming',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['ads', 'social'],
    hasAiStep: false,
    buildSteps: () => [
      {
        id: 'notify_marketing',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
      {
        id: 'propose_boost',
        kind: 'action',
        actionType: 'ads.campaign.launch',
        config: {
          title: 'Đề xuất đẩy quảng cáo cho bài đăng {{trigger.variant.postId}}',
          payload: {
            postId: '{{trigger.variant.postId}}',
            variantId: '{{trigger.variant.id}}',
          },
        },
      },
    ],
  },
  {
    templateKey: 'sign_renewal_draft_proposal',
    titleVi: 'Hợp đồng sắp gia hạn (30/14/7 ngày) -> Tóm tắt & đề xuất bản nháp eSign',
    titleEn: 'Signed contract renewal due (30/14/7d) -> Brief & draft proposal',
    descriptionVi:
      'Quét nghĩa vụ gia hạn đã xác nhận ở mốc 30, 14 và 7 ngày (loại trừ hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư), Vy tóm tắt ngắn từ siêu dữ liệu không mật (có mẫu dự phòng khi tắt AI) và đưa đề xuất bản nháp eSign vào Hộp duyệt.',
    descriptionEn:
      'Scan confirmed renewal obligations at 30, 14, and 7-day buckets (strictly excluding HR contracts, meeting minutes, and private retained envelopes), summarize sanitized non-confidential metadata with deterministic AI-off fallback, and queue a human-approved draft-only eSign proposal.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.obligation.renewal_due',
    triggerConfig: { withinDays: 30 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['sign'],
    hasAiStep: true,
    buildSteps: () => [
      {
        id: 'summarize_renewal',
        kind: 'ai',
        actionType: 'ai.summarize',
        when: { kind: 'rule', field: 'envelope.isMultiDocument', op: 'eq', value: false },
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          purpose: 'renewal_brief',
          instruction:
            'Tóm tắt ngắn gọn bằng tiếng Việt thông tin gia hạn hợp đồng đã ký từ siêu dữ liệu không mật để chuẩn bị bản nháp gia hạn.',
        },
      },
      {
        id: 'propose_renewal_draft',
        kind: 'action',
        actionType: 'sign.envelope_draft.create_approved',
        when: { kind: 'rule', field: 'envelope.isMultiDocument', op: 'eq', value: false },
        config: {
          title:
            'Đề xuất bản nháp gia hạn hợp đồng (mốc {{trigger.obligation.bucket}}, hết hạn {{trigger.obligation.expiryDate}})',
          payload: {
            sourceEnvelopeId: '{{trigger.envelope.id}}',
            relationshipKind: 'renewal',
            renewalBrief: '{{steps.summarize_renewal.summary}}',
          },
        },
      },
      {
        id: 'notify_multidoc_template',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        when: { kind: 'rule', field: 'envelope.isMultiDocument', op: 'eq', value: true },
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'sign_envelope_expiring_soon_review',
    titleVi: 'Hồ sơ eSign sắp hết hạn -> Tạo việc rà soát & nhắc nội bộ',
    titleEn: 'eSign envelope expiring soon -> Review task & internal notice',
    descriptionVi:
      'Quét hồ sơ eSign đang gửi hoặc đang ký sắp hết hạn trong 3 ngày (loại trừ hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư), tạo đầu việc rà soát nội bộ (R1) và gửi thông báo chỉ kèm liên kết. Không gọi AI và không tự gửi email/tin nhắn.',
    descriptionEn:
      'Scan active eSign envelopes expiring within 3 days (strictly excluding HR contracts, meeting minutes, and private retained envelopes), create an R1 internal review task, and send a link-only notice. Zero AI calls and zero auto-send.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.envelope.expiring_soon',
    triggerConfig: { withinDays: 3 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['sign'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_expiry_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát hồ sơ eSign sắp hết hạn (còn {{trigger.envelope.daysUntilExpiry}} ngày)',
          description:
            'Hồ sơ eSign {{trigger.envelope.id}} (nguồn: {{trigger.envelope.sourceKind}}) sắp hết hạn trong {{trigger.envelope.daysUntilExpiry}} ngày. Vui lòng mở Ludy eSign để kiểm tra tiến độ ký hoặc gia hạn thủ công. Không tự động gửi email hay tin nhắn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'sign_declined_or_change_request_recovery',
    titleVi: 'Hồ sơ eSign bị từ chối/sửa điều khoản -> Tạo việc xử lý & nhắc nội bộ',
    titleEn: 'eSign declined or change request -> Recovery task & internal notice',
    descriptionVi:
      'Quét hồ sơ eSign bị từ chối (14 ngày gần nhất, chưa xác nhận) hoặc đang có yêu cầu chỉnh sửa điều khoản mở (loại trừ hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư), tạo đầu việc xử lý nội bộ (R1) và gửi thông báo chỉ kèm liên kết. Không đưa bình luận hay trích dẫn điều khoản từ đối tác vào luồng, không gọi AI và không tự gửi email/tin nhắn.',
    descriptionEn:
      'Scan declined eSign envelopes (last 14 days, unacknowledged) or active envelopes with open clause change requests (strictly excluding HR contracts, meeting minutes, and private retained envelopes), create an R1 internal recovery task, and send a link-only notice. Zero untrusted counterparty comments or clause excerpts, zero AI calls, and zero auto-send.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.envelope.attention_needed',
    triggerConfig: { lookbackDays: 14 },
    conditions: {
      combinator: 'and',
      rules: [
        {
          kind: 'rule',
          field: 'envelope.reason',
          op: 'in',
          value: ['declined', 'change_request_open'],
        },
      ],
    },
    requiredModules: ['sign'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_recovery_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Xử lý hồ sơ eSign cần chú ý ({{trigger.envelope.reason}})',
          description:
            'Hồ sơ eSign {{trigger.envelope.id}} (nguồn: {{trigger.envelope.sourceKind}}, lý do: {{trigger.envelope.reason}}, yêu cầu chỉnh sửa đang mở: {{trigger.envelope.openChangeRequestCount}}, mốc: {{trigger.envelope.bucket}}) cần rà soát. Vui lòng mở trực tiếp Ludy eSign để kiểm tra và xử lý thủ công. Không chứa nội dung trao đổi của đối tác và không tự động gửi email hay tin nhắn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'sign_stuck_viewed_nudge',
    titleVi: 'Hồ sơ eSign đã xem >= 48 giờ chưa ký -> Tạo việc & ghi chú nhắc nhẹ',
    titleEn: 'eSign viewed 48h+ without signing -> Review item & reminder draft',
    descriptionVi:
      'Quét hồ sơ eSign đang chờ ký đã được người ký (không phải CC) mở xem từ 48 giờ trở lên mà chưa ký (loại trừ hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư), soạn bản nháp ghi chú nhắc nhẹ (có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát nội bộ (R1) và gửi thông báo chỉ kèm liên kết. Không chứa nội dung trao đổi đối tác và không tự động gửi email/Zalo/SMS.',
    descriptionEn:
      'Scan active eSign envelopes where a non-CC signer viewed the document at least 48 hours ago without signing (strictly excluding HR contracts, meeting minutes, and private retained envelopes), stage a polite reminder draft note (metered AI with deterministic AI-off fallback), create an R1 internal follow-up item, and send a link-only notice. Zero untrusted counterparty prose and zero auto-send.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.envelope.attention_needed',
    triggerConfig: {},
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'envelope.reason', op: 'eq', value: 'stuck_viewed' }],
    },
    requiredModules: ['sign'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'draft_followup_note',
        kind: 'ai',
        actionType: 'ai.draft',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          purpose: 'internal_note',
          includeSubject: true,
          forbidNewNumbers: true,
          fallbackSubject: 'Nhắc nhẹ hồ sơ eSign đã xem chưa ký ({{trigger.envelope.bucket}})',
          fallbackBody:
            'Chào anh/chị,\n\nHồ sơ eSign {{trigger.envelope.id}} đã được mở xem hơn 48 giờ ({{trigger.envelope.daysSinceEvent}} ngày kể từ lần xem) nhưng chưa hoàn tất ký. Vui lòng mở trực tiếp Ludy eSign để kiểm tra và chủ động liên hệ nếu đối tác cần hỗ trợ hoặc điều chỉnh thông tin.\n\n(Bản nháp chờ người duyệt và gửi thủ công, KHÔNG tự động gửi.)',
          instruction:
            'Soạn ghi chú nhắc nhẹ ngắn gọn, lịch sự bằng tiếng Việt cho hồ sơ eSign đã mở xem >= 48 giờ chưa ký từ siêu dữ liệu không mật. Không bịa số liệu mới, không chứa thông tin đối tác mật và không tự động gửi email hay tin nhắn.',
        },
      },
      {
        id: 'create_nudge_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Nhắc nhẹ hồ sơ eSign đã xem >= 48 giờ ({{trigger.envelope.bucket}})',
          description:
            'Hồ sơ eSign {{trigger.envelope.id}} (nguồn: {{trigger.envelope.sourceKind}}, lý do: {{trigger.envelope.reason}}, số ngày kể từ lần xem: {{trigger.envelope.daysSinceEvent}}, mốc: {{trigger.envelope.bucket}}) đã mở xem >= 48 giờ nhưng chưa ký.\n\nGhi chú nhắc nhẹ (bản nháp chờ người duyệt và gửi thủ công, KHÔNG tự động gửi):\n{{steps.draft_followup_note.subject}}\n{{steps.draft_followup_note.body}}\n\nVui lòng mở trực tiếp Ludy eSign để kiểm tra và xử lý thủ công. Không chứa nội dung trao đổi của đối tác.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'sign_installment_due_followup',
    titleVi: 'Đợt thanh toán eSign đến hạn/quá hạn -> Nháp lời nhắc & tạo việc rà soát',
    titleEn: 'eSign installment due/overdue -> Draft reminder & collection review task',
    descriptionVi:
      'Quét các đợt thanh toán hợp đồng eSign đến hạn trong 7 ngày hoặc quá hạn (loại trừ hợp đồng nhân sự, biên bản họp và hồ sơ riêng tư), soạn bản nháp lời nhắc thanh toán tiếng Việt (có mẫu dự phòng khi tắt AI) và đưa vào đầu việc rà soát nội bộ (R1) kèm số tiền chính xác. Chỉ lưu bản nháp chờ người duyệt, không bao giờ tự gửi email hoặc tin nhắn.',
    descriptionEn:
      'Scan pending or overdue eSign contract installments due within 7 days (strictly excluding HR contracts, meeting minutes, and private retained envelopes), stage a Vietnamese reminder draft (metered AI with deterministic AI-off fallback) inside an R1 internal collection review task with exact decimal amounts. Draft only for human approval; never auto-sends emails or messages.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.installment.due',
    triggerConfig: { withinDays: 7 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['sign'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'draft_installment_reminder',
        kind: 'ai',
        actionType: 'ai.draft',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          purpose: 'sign_installment_reminder',
          includeSubject: true,
          instruction:
            'Soạn bản nháp lời nhắc thanh toán đợt hợp đồng eSign lịch sự bằng tiếng Việt từ siêu dữ liệu không mật. Không bịa số tiền mới và không tự động gửi email hay tin nhắn.',
        },
      },
      {
        id: 'create_collection_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title:
            'Rà soát đợt thanh toán #{{trigger.installment.seq}} ({{trigger.installment.bucket}}, hạn {{trigger.installment.dueDate}})',
          description:
            'Hợp đồng eSign {{trigger.envelope.id}} có đợt thanh toán #{{trigger.installment.seq}} trị giá {{trigger.installment.amount}} {{trigger.installment.currency}} (hạn {{trigger.installment.dueDate}}, mốc {{trigger.installment.bucket}}, số ngày quá hạn: {{trigger.installment.overdueDays}}).\n\nBản nháp nhắc thanh toán (chờ người kiểm tra và gửi thủ công, KHÔNG tự động gửi):\nTiêu đề: {{steps.draft_installment_reminder.subject}}\n{{steps.draft_installment_reminder.body}}\n\nVui lòng mở Ludy eSign để kiểm tra sao kê và xác nhận hoặc nhắc thanh toán thủ công.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_probation_ending_review',
    titleVi: 'Thử việc sắp hết hạn (60 ngày) -> Tóm tắt & tạo việc đánh giá',
    titleEn: 'Probation ending soon (60 days) -> Summary & review task',
    descriptionVi:
      'Quét nhân sự sắp hết hạn thử việc (Điều 25 BLLĐ 2019), tóm tắt không chứa lương/PII (có mẫu dự phòng khi tắt AI), tạo việc đánh giá và gửi thông báo chỉ kèm liên kết. Quyết định chính thức do quản lý thực hiện trong Ludy.',
    descriptionEn:
      'Scan employees approaching probation end (Labor Code 2019 Art. 25), create a zero-PII/zero-salary summary with deterministic Vietnamese fallback when AI is off, open a review task, and send a link-only notice. Humans decide in Ludy.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.probation.ending_soon',
    triggerConfig: { horizonDays: 60 },
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'probation.daysLeft', op: 'lte', value: 60 }],
    },
    requiredModules: ['hr'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_probation',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn bằng tiếng Việt nhắc lịch đánh giá thử việc theo Điều 25 BLLĐ 2019 dựa trên mốc ngày còn lại. Tuyệt đối không nêu mã nhân viên, tên, lương, CCCD, BHXH hoặc tự quyết định.',
          fallbackText:
            'Nhắc lịch đánh giá thử việc (Điều 25 BLLĐ 2019): có hồ sơ đến hạn ngày {{trigger.probation.dueDate}} (mốc {{trigger.probation.daysLeftBucket}}). Vui lòng mở Ludy Nhân sự để thực hiện đánh giá và quyết định.',
        },
      },
      {
        id: 'create_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát đánh giá thử việc (mốc {{trigger.probation.daysLeftBucket}})',
          description:
            '{{steps.summarize_probation.summary}}\nMở Ludy Nhân sự (chỉ quản lý có quyền xem hồ sơ) để thực hiện đánh giá thử việc (hr.probation.decide). Hệ thống không tự động duyệt hoặc chấm dứt.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_hr',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_contract_expiring_renewal',
    titleVi: 'Hợp đồng sắp hết hạn (30 ngày) -> Tóm tắt & tạo việc gia hạn',
    titleEn: 'Fixed-term contract expiring soon (30 days) -> Summary & renewal task',
    descriptionVi:
      'Quét hợp đồng xác định thời hạn sắp hết hạn (thông báo trước 30 ngày & trần 2 lần theo Điều 20(2) BLLĐ 2019), tóm tắt không chứa lương/PII (có mẫu dự phòng khi tắt AI), tạo việc rà soát và gửi thông báo chỉ kèm liên kết. Gia hạn do quản lý thực hiện trong Ludy.',
    descriptionEn:
      'Scan fixed-term contracts approaching expiry (30-day notice & Art. 20(2) 2-term cap), create a zero-PII/zero-salary summary with deterministic Vietnamese fallback when AI is off, open a renewal task, and send a link-only notice. Humans renew in Ludy.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.contract.expiring_soon',
    triggerConfig: { horizonDays: 30 },
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'contract.daysLeft', op: 'lte', value: 30 }],
    },
    requiredModules: ['hr'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_renewal',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn bằng tiếng Việt nhắc lịch rà soát gia hạn hợp đồng lao động theo Điều 20(2) BLLĐ 2019 dựa trên mốc ngày còn lại và thứ tự hợp đồng. Tuyệt đối không nêu mã nhân viên, tên, lương, CCCD, BHXH hoặc tự gia hạn.',
          fallbackText:
            'Nhắc lịch gia hạn hợp đồng lao động (Điều 20(2) BLLĐ 2019): có hợp đồng đến hạn ngày {{trigger.contract.dueDate}} (mốc {{trigger.contract.daysLeftBucket}}, lần HĐ thứ {{trigger.contract.fixedTermSequence}}). Vui lòng mở Ludy Nhân sự để kiểm tra trần 2 lần và gia hạn.',
        },
      },
      {
        id: 'create_renewal_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát gia hạn HĐLĐ (mốc {{trigger.contract.daysLeftBucket}})',
          description:
            '{{steps.summarize_renewal.summary}}\nMở Ludy Nhân sự (chỉ quản lý có quyền xem hồ sơ) để thực hiện gia hạn hợp đồng (hr.contract.renew). Hệ thống không tự động gia hạn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_hr',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'expense_budget_threshold_alert',
    titleVi: 'Ngân sách chi phí chạm 80%/100% -> Cảnh báo chủ doanh nghiệp',
    titleEn: 'Expense budget 80%/100% -> Owner threshold alert',
    descriptionVi:
      'Định kỳ kiểm tra nhóm chi phí vượt ngưỡng cảnh báo (mặc định 80%) hoặc 100% ngân sách tháng. Ly tóm tắt số liệu tổng hợp (không có tên đối tác/MST) kèm bản dự phòng khi tắt AI và gửi thông báo cho chủ doanh nghiệp.',
    descriptionEn:
      'Periodically checks operating expense categories crossing the warning threshold (default 80%) or 100% monthly cap. Ly writes a hedged aggregate-only alert (no party names or tax codes) with deterministic fallback and notifies owners.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.expense_budget.threshold_crossed',
    triggerConfig: { minThreshold: 'warning' },
    // finance.flow.budget_alerts already filters by per-category warningPct (50..99) and minThreshold;
    // keep conditions empty so custom warningPct < 80% is never skipped as CONDITIONS_NOT_MET.
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: () => [
      {
        id: 'summarize_budget_alert',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          purpose: 'finance.budget_alert',
          instruction: 'Viết cảnh báo ngắn có rào đón về nhóm chi phí tiệm cận hoặc vượt ngân sách tháng.',
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_approval_waiting_notify',
    titleVi: 'Đơn nhân sự chờ duyệt -> Nhắc nội bộ & tạo việc kiểm tra',
    titleEn: 'HR request awaiting approval -> Internal nudge & review task',
    descriptionVi:
      'Khi có đơn nhân sự mới chờ duyệt (nghỉ phép, tăng ca, giải trình công, công tác, tạm ứng, chi phí, hoa hồng hoặc ngân sách lương), tạo đầu việc nhắc rà soát nội bộ và gửi thông báo chỉ kèm liên kết (không chứa tên, lương, email, CCCD, lý do hay mã hồ sơ; không gọi AI).',
    descriptionEn:
      'When an HR request awaits approval (leave, overtime, attendance correction, business trip, salary advance, staff expense, commission, or payroll budget), create a content-free internal review task and send a link-only notice (zero names, salary, email, ID, reason, or UUIDs; zero AI calls).',
    category: 'operations_hr',
    triggerType: 'event',
    triggerEvent: 'hr.approval.waiting',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Kiểm tra đơn nhân sự đang chờ duyệt',
          description:
            'Có yêu cầu nhân sự mới đang chờ xem xét. Mở Ludy Nhân sự (Hàng chờ duyệt) để kiểm tra và phê duyệt. Thông báo này không chứa thông tin cá nhân hay số tiền lương.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_approvers',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_payslip_published_close_tasks',
    titleVi: 'Phát hành phiếu lương -> Tạo checklist BHXH & thuế TNCN',
    titleEn: 'Payslips published -> Monthly BHXH & PIT close checklist',
    descriptionVi:
      'Sau khi phát hành phiếu lương, tự động tạo việc checklist chốt sau kỳ lương (đối soát BHXH/BHYT/BHTN, thuế TNCN và lưu trữ chứng từ) kèm thông báo chỉ kèm liên kết. Không chứa số tiền lương hay thông tin nhân viên và không gọi AI.',
    descriptionEn:
      'After payslips are published, automatically create a post-payroll close checklist task (BHXH/BHYT/BHTN reconciliation, PIT filing check, and archival) with a link-only notice. Contains zero salary or employee PII and makes zero AI calls.',
    category: 'operations_hr',
    triggerType: 'event',
    triggerEvent: 'hr.payslip.published',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_close_checklist',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Checklist sau kỳ lương: BHXH & thuế TNCN',
          description:
            'Phiếu lương đã được phát hành. Vui lòng hoàn tất các bước sau kỳ lương trong Ludy Nhân sự / Kế toán:\n- Đối soát danh sách trích nộp BHXH, BHYT, BHTN và kinh phí công đoàn\n- Kiểm tra tờ khai và lịch nộp thuế TNCN theo kỳ\n- Đối chiếu chi trả ngân hàng và lưu trữ chứng từ kỳ lương\nThông báo này không chứa số tiền lương hay dữ liệu cá nhân.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'recurring_expense_due_voucher_draft',
    titleVi: 'Chi phí định kỳ đến hạn -> Tạo đề xuất phiếu chi nháp',
    titleEn: 'Recurring expense due -> Queue draft voucher proposal',
    descriptionVi:
      'Định kỳ quét các mẫu chi phí cố định đến hạn trong tháng chưa có chứng từ nháp và đưa đề xuất phiếu chi/báo Nợ vào Hộp duyệt (R3/MFA). Không bao giờ tự động ghi sổ.',
    descriptionEn:
      'Periodically scans due recurring fixed-expense templates without an active draft and queues proposal-only cash/bank payment vouchers for human R3/MFA approval. Never auto-posts.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.recurring_expense.due',
    triggerConfig: { leadDays: 0 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: false,
    buildSteps: () => [
      {
        id: 'propose_recurring_voucher',
        kind: 'action',
        actionType: 'finance.voucher.record',
        config: {
          title: 'Đề xuất phiếu chi định kỳ ({{trigger.recurring.month}})',
          payload: {
            templateId: '{{trigger.recurring.templateId}}',
            month: '{{trigger.recurring.month}}',
            type: '{{trigger.recurring.voucherType}}',
            date: '{{trigger.recurring.voucherDate}}',
            cashAccount: '{{trigger.recurring.cashAccount}}',
            partyId: '{{trigger.recurring.partyId}}',
            description: '{{trigger.recurring.description}}',
            legalEntityId: '{{trigger.recurring.legalEntityId}}',
            lines: [
              {
                account: '{{trigger.recurring.expenseAccount}}',
                amount: '{{trigger.recurring.amount}}',
              },
            ],
          },
        },
      },
    ],
  },
  {
    templateKey: 'bank_import_triage_review',
    titleVi: 'Nhập sao kê ngân hàng -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Bank statement imported -> Summary & review task',
    descriptionVi:
      'Khi sao kê ngân hàng vừa nhập có dòng cần xem, tạo ngay công việc rà soát nội bộ (R1) kèm bản tóm tắt số lượng tổng hợp và cờ trạng thái (có mẫu dự phòng khi tắt AI). Không chứa số tài khoản thô và không tự động ghi sổ.',
    descriptionEn:
      'When an imported bank statement has lines requiring attention, creates an R1 internal review task with an optional metered flows.summarize brief using aggregate counts and flags only (deterministic fallback when AI is off). Zero raw account numbers and zero auto-posting.',
    category: 'finance_ar',
    triggerType: 'event',
    triggerEvent: 'finance.bank.imported',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_bank_import',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn số lượng dòng sao kê ngân hàng cần rà soát dựa trên số liệu tổng hợp và cờ trạng thái. Tuyệt đối không nêu số tài khoản, mã ngân hàng, thông tin mật hoặc tự động hạch toán.',
          fallbackText:
            'Sao kê ngân hàng vừa nhập có {{trigger.bankImport.totalLines}} dòng ({{trigger.bankImport.ambiguousCount}} dòng cần rà soát, {{trigger.bankImport.conflictCount}} dòng xung đột tham chiếu). Vui lòng mở Ludy Tài chính để kiểm tra và duyệt hạch toán thủ công.',
        },
      },
      {
        id: 'create_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát sao kê ngân hàng vừa nhập ({{trigger.bankImport.ambiguousCount}} dòng cần xem)',
          description:
            '{{steps.summarize_bank_import.summary}}\nMở Ludy Tài chính để đối chiếu và tự tay xác nhận hạch toán. Luồng không tự động ghi sổ hoặc gửi tin nhắn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
    ],
  },
  {
    templateKey: 'portal_list_reconcile_review',
    titleVi: 'Ghi nhận bảng kê cổng thuế -> Tóm tắt & tạo việc đối chiếu',
    titleEn: 'GDT portal list recorded -> Summary & reconciliation task',
    descriptionVi:
      'Kích hoạt sau khi người dùng hoàn tất bước nhập bảng kê từ cổng thuế (giữ nguyên ADR-0036 O3: không lưu mật khẩu cổng thuế, không xử lý CAPTCHA). Tạo công việc đối chiếu nội bộ (R1) kèm bản tóm tắt số liệu tổng hợp có mẫu dự phòng khi tắt AI.',
    descriptionEn:
      'Triggers after human-assisted GDT portal list import, keeping ADR-0036 O3 intact with zero stored portal passwords or CAPTCHA handling. Creates an R1 internal reconciliation review task with an optional metered flows.summarize brief using aggregate counts and flags only (deterministic fallback when AI is off). Zero auto-posting.',
    category: 'finance_ar',
    triggerType: 'event',
    triggerEvent: 'finance.portal_list.recorded',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_portal_list',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn bảng kê hóa đơn cổng thuế vừa nhập thủ công dựa trên số lượng tổng hợp và cờ trạng thái. Tuyệt đối không nêu mã số thuế, thông tin đăng nhập cổng thuế, dữ liệu mật hoặc tự động hạch toán.',
          fallbackText:
            'Bảng kê cổng thuế kỳ {{trigger.portalList.period}} (trạng thái: {{trigger.portalList.status}}): {{trigger.portalList.rowCount}} hóa đơn, {{trigger.portalList.skippedCount}} bỏ qua, {{trigger.portalList.ownSalesCount}} dòng khác chiều đã bỏ qua, {{trigger.portalList.otherBuyerCount}} khác người mua. Mở Ludy Tài chính để kiểm tra và đối chiếu.',
        },
      },
      {
        id: 'create_reconcile_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Đối chiếu bảng kê cổng thuế kỳ {{trigger.portalList.period}}',
          description:
            '{{steps.summarize_portal_list.summary}}\nBảng kê được nhập sau bước hỗ trợ của người dùng (ADR-0036 O3: không lưu mật khẩu cổng thuế, không xử lý CAPTCHA). Luồng không tự động ghi sổ hoặc gửi tin nhắn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
    ],
  },
  {
    templateKey: 'finance_month_end_kickoff',
    titleVi: 'Sắp cuối tháng -> Tóm tắt sẵn sàng & tạo việc khóa sổ',
    titleEn: 'Month-end approaching -> Readiness summary & close kickoff task',
    descriptionVi:
      'Tự động chạy theo cửa sổ trước/sau ngày cuối tháng (bỏ qua kỳ đã khóa và tổ chức chưa có dữ liệu theo #13707). Ly tóm tắt số lượng sẵn sàng tổng hợp (không chứa số tài khoản thô/mật khẩu, có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát nội bộ và gửi thông báo chỉ kèm liên kết. Không tự động ghi sổ, khóa kỳ hay nộp thuế.',
    descriptionEn:
      'Runs on a configurable window before/after month end (skips locked periods and empty orgs per #13707). Ly summarizes aggregate readiness counts only (zero raw account numbers or secrets, deterministic fallback when AI is off), creates an internal review task, and sends a link-only notice. Never auto-posts, auto-locks, or files taxes.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.month_end.approaching',
    triggerConfig: { leadDays: 5, graceDaysAfter: 5 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_month_end',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng sẵn sàng khóa sổ tháng dựa trên số lượng tổng hợp và trạng thái (no_data/ready/needs_review). Tuyệt đối không nêu số tài khoản thô, tên đối tác, mã số thuế, thông tin mật hoặc tự động ghi sổ, khóa kỳ hay nộp thuế.',
          fallbackText:
            'Rà soát khóa sổ kỳ {{trigger.monthEnd.period}} ({{trigger.monthEnd.windowLabel}}, hạn cuối kỳ {{trigger.monthEnd.monthEndDate}}, trạng thái: {{trigger.monthEnd.statusLabel}}): {{trigger.monthEnd.pendingProposals}} đề xuất tài chính chờ duyệt, {{trigger.monthEnd.unbookedBankLines}} dòng sao kê chưa hạch toán, {{trigger.monthEnd.portalListsCount}} bảng kê cổng thuế đã ghi nhận, khóa kho mở: {{trigger.monthEnd.stockCloseLabel}} (tổng mục mở: {{trigger.monthEnd.openItemsCount}}). Mở Ludy Tài chính để kiểm tra, hoàn tất đối chiếu và tự tay khóa sổ.',
        },
      },
      {
        id: 'create_close_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        when: {
          kind: 'rule',
          field: 'monthEnd.isFirstWindowForPeriod',
          op: 'eq',
          value: true,
        },
        config: {
          title: 'Chuẩn bị khóa sổ kỳ {{trigger.monthEnd.period}} ({{trigger.monthEnd.windowLabel}})',
          description:
            '{{steps.summarize_month_end.summary}}\nMở Ludy Tài chính để kiểm tra checklist chốt sổ, đối chiếu bảng kê cổng thuế (ADR-0036 O3: nhập thủ công có hỗ trợ của người dùng) và chứng từ gốc hợp lệ (#8257). Hệ thống không tự động ghi sổ, không tự khóa kỳ và không tự nộp tờ khai thuế.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'tax_deadline_readiness_check',
    titleVi: 'Sắp đến hạn thuế (14/7/3/1 ngày, quá hạn) -> Kiểm tra sẵn sàng & nhắc việc',
    titleEn: 'Tax deadline approaching (14/7/3/1d, overdue) -> Readiness check & task',
    descriptionVi:
      'Tự động kiểm tra nghĩa vụ thuế sắp đến hạn hoặc quá hạn (GTGT, TNCN, TNDN, nhà thầu nước ngoài) theo từng pháp nhân, bỏ qua tổ chức chưa có dữ liệu (#13707). Ly tóm tắt số lượng sẵn sàng không mật (có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát nội bộ và gửi thông báo chỉ kèm liên kết. Không lưu mật khẩu cổng thuế (ADR-0036 O3), biên nhận thuế chỉ tải lên lưu trữ (#8257) và không tự nộp tờ khai.',
    descriptionEn:
      'Automatically checks approaching or overdue tax deadlines (VAT, PIT, CIT, FCT) per legal entity, skipping empty entities (#13707). Summarizes PII-free readiness counts (deterministic fallback when AI is off), creates an internal review task, and sends a link-only notice. Zero GDT passwords or CAPTCHA (ADR-0036 O3), tax_filing_receipt remains upload-only (#8257), and zero auto-filing.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.tax_deadline.approaching',
    triggerConfig: { horizonDays: 14 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_tax_deadline',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng sẵn sàng cho hạn nộp thuế sắp đến dựa trên số lượng tổng hợp và trạng thái (ready/attention/blocked). Tuyệt đối không nêu số tiền, mã số thuế, tên đối tác, thông tin cổng thuế hay tự động nộp tờ khai.',
          fallbackText:
            'Cảnh báo hạn thuế {{trigger.taxDeadline.obligationLabel}} kỳ {{trigger.taxDeadline.period}} ({{trigger.taxDeadline.bucketLabel}}, hạn {{trigger.taxDeadline.dueDate}}, trạng thái: {{trigger.taxDeadline.readinessLabel}}): {{trigger.taxDeadline.blockerCount}} điểm chặn, {{trigger.taxDeadline.attentionCount}} lưu ý cần kiểm tra. Toàn bộ lịch thuế: {{trigger.taxDeadline.overdueCount}} quá hạn, {{trigger.taxDeadline.dueSoon7dCount}} sắp đến hạn trong 7 ngày, {{trigger.taxDeadline.blockedCount}} mục bị chặn.',
        },
      },
      {
        id: 'create_tax_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Kiểm tra sẵn sàng {{trigger.taxDeadline.obligationLabel}} kỳ {{trigger.taxDeadline.period}} ({{trigger.taxDeadline.bucketLabel}})',
          description:
            '{{steps.summarize_tax_deadline.summary}}\nMở Ludy Tài chính (Lịch thuế) để kiểm tra chứng từ, nộp tờ khai thủ công trên cổng thuế (ADR-0036 O3: không lưu mật khẩu cổng thuế, không xử lý CAPTCHA) và tải biên nhận nộp thuế lên để lưu trữ (#8257). Hệ thống không tự động nộp tờ khai.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'voucher_recorded_high_value_review',
    titleVi: 'Phiếu thu/chi giá trị lớn -> Tạo việc rà soát & nhắc nội bộ',
    titleEn: 'High-value voucher recorded -> Review task & internal notice',
    descriptionVi:
      'Khi có phiếu thu, phiếu chi, báo Có hoặc báo Nợ từ 10.000.000 theo đồng tiền ghi sổ (so sánh thập phân chính xác, có thể chỉnh ngưỡng sau khi cài), tự động tạo đầu việc rà soát nội bộ (R1) và gửi thông báo chỉ kèm liên kết (không rò rỉ nội dung phiếu, không gọi AI).',
    descriptionEn:
      'When a cash or bank voucher of 10,000,000 or more in the org book currency is recorded (exact decimal comparison, adjustable after install), automatically creates an R1 internal review task and dispatches a link-only notice (zero leaked voucher details, zero AI calls).',
    category: 'finance_ar',
    triggerType: 'event',
    triggerEvent: 'finance.voucher.recorded',
    triggerConfig: {},
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'voucher.amount', op: 'gte', value: '10000000' }],
    },
    requiredModules: ['finance'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_voucher_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát phiếu thu/chi giá trị lớn',
          description:
            'Đã ghi nhận phiếu thu/chi vượt ngưỡng rà soát (mã phiếu: {{trigger.voucher.id}}). Vui lòng mở Ludy Tài chính để kiểm tra chứng từ gốc, đối tượng và định khoản. Không gọi AI và thông báo chỉ kèm liên kết.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'advance_overdue_review',
    titleVi: 'Tạm ứng nhân viên quá hạn (TK 141) -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Overdue staff advances (141) -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện các nhóm tạm ứng nhân viên (TK 141 / 1130) quá hạn trên 30 ngày theo tuổi nợ (31-60, 61-90, trên 90 ngày). Hệ thống chỉ tổng hợp số lượng và chỉ số không gắn tên hay mã nhân viên (có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát R1 cho kế toán và gửi thông báo chỉ kèm liên kết. Không tự động khấu trừ lương hay ghi sổ.',
    descriptionEn:
      'Automatically detects overdue employee advance buckets (TK 141 / 1130) past 30 days by age (31-60, 61-90, over 90 days). Aggregates counts and summary flags only with zero employee names or party IDs (deterministic fallback when AI is off), creates an R1 accountant review task, and sends a link-only notice. Zero payroll deductions or ledger edits.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.advance.overdue',
    triggerConfig: { minOverdueDays: 31 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_advance_overdue',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình tạm ứng nhân viên quá hạn chỉ dựa trên nhóm tuổi nợ và số lượng tổng hợp. Tuyệt đối không nêu tên nhân viên, mã nhân sự, số tiền hay đề xuất tự động khấu trừ lương.',
        },
      },
      {
        id: 'create_advance_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title:
            'Rà soát tạm ứng TK {{trigger.advanceOverdue.accountCode}} {{trigger.advanceOverdue.bucketLabel}}',
          description:
            '{{steps.summarize_advance_overdue.summary}}\nMở Ludy Tài chính để kiểm tra chi tiết từng khoản tạm ứng, xử lý các khoản chưa gắn người hoặc hoàn ứng vượt và lập đề xuất chờ phê duyệt. Hệ thống không tự động khấu trừ lương hay ghi sổ.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'payable_overdue_review',
    titleVi: 'Công nợ phải trả TK 331 quá hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Overdue payables (331) -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện các nhóm công nợ phải trả nhà cung cấp (TK 331) quá hạn theo từng pháp nhân, bỏ qua đơn vị chưa có dữ liệu (#13707). Ly tóm tắt số lượng tổng hợp (có mẫu dự phòng khi tắt AI, không gửi tên nhà cung cấp hay số tài khoản ngân hàng cho AI), tạo đầu việc rà soát R1 để lập lịch thanh toán chờ duyệt và gửi thông báo chỉ kèm liên kết. Không tự động tạo phiếu chi hay chuyển tiền.',
    descriptionEn:
      'Automatically detects overdue supplier payable buckets (TK 331) per legal entity, skipping empty entities (#13707). Summarizes aggregate counts (deterministic fallback when AI is off, excluding supplier names and bank account numbers from AI facts), creates an R1 review task to schedule payment for human approval, and sends a link-only notice. Zero automatic supplier payment or bank transfer creation.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.payable.overdue',
    triggerConfig: { minOverdueDays: 1 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_payable_overdue',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình công nợ phải trả TK 331 quá hạn dựa trên số lượng tổng hợp và nhóm tuổi nợ. Tuyệt đối không nêu tên nhà cung cấp, số tài khoản ngân hàng hay thông tin thanh toán.',
        },
      },
      {
        id: 'create_payable_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát công nợ TK 331 {{trigger.payableOverdue.bucketLabel}}',
          description:
            '{{steps.summarize_payable_overdue.summary}}\nMở Ludy Tài chính để đối chiếu hóa đơn mua hàng, kiểm tra hạn thanh toán và lập lịch thanh toán nhà cung cấp chờ phê duyệt. Hệ thống không tự động tạo lệnh chi hay chuyển tiền.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_journey_overdue_followup',
    titleVi: 'Bước hội nhập/nghỉ việc quá hạn -> Tạo việc & nhắc nội bộ',
    titleEn: 'Overdue onboarding/exit journey step -> Follow-up task & link-only notice',
    descriptionVi:
      'Định kỳ quét các bước hội nhập (ngày 1/30/60/90) hoặc nghỉ việc đã công bố bị quá hạn (mốc 1/7/14 ngày). Tự động loại trừ mục nhạy cảm, nhân sự đã xóa và nghỉ việc chưa công bố (#13735); tạo đầu việc nhắc rà soát nội bộ (R1) không chứa nội dung cá nhân và gửi thông báo chỉ kèm liên kết. Không gọi AI và không tự chấm dứt hợp đồng.',
    descriptionEn:
      'Periodically scans overdue onboarding (day 1/30/60/90) or disclosed exit journey steps (1/7/14-day buckets). Strictly excludes sensitive items, erased employees, and undisclosed exits (#13735); creates a content-free R1 internal review task and dispatches a link-only notice. Zero AI calls and zero auto-termination.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.journey.overdue',
    triggerConfig: { minDaysOverdue: 1 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_journey_followup_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Kiểm tra bước hành trình nhân sự quá hạn',
          description:
            'Có bước checklist hội nhập hoặc nghỉ việc đã quá hạn cần rà soát. Mở Ludy Nhân sự để kiểm tra chi tiết và cập nhật tiến độ. Thông báo này không chứa tên nhân viên, tiêu đề mục, nội dung nhạy cảm hay mã hồ sơ; không tự động chấm dứt hợp đồng.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'original_invoice_mismatch_recovery',
    titleVi: 'Hóa đơn gốc XML lệch/chưa xác minh -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Flagged original XML invoice -> Summary & recovery review task',
    descriptionVi:
      'Khi hóa đơn gốc XML về sau có số liệu khác chứng từ đã ghi sổ hoặc chữ ký số chưa xác minh/không có, tự động tạo việc rà soát nội bộ (R1) kèm tóm tắt trạng thái (có mẫu dự phòng khi tắt AI) và gửi thông báo chỉ kèm liên kết mở thẳng đề xuất trong Hộp duyệt để xử lý. Không đưa nội dung XML thô hay số tiền vào công việc chung, không tự động sửa sổ hay đảo bút toán.',
    descriptionEn:
      'When a later-arriving original XML e-invoice differs from the posted document or has an unverified/missing digital signature, automatically create an R1 internal review task with an optional status summary (deterministic fallback when AI is off) and send a link-only notice opening the Inbox proposal remedy view. Excludes raw XML text and amounts from org-visible tasks; zero automatic ledger edits or reversals.',
    category: 'finance_ar',
    triggerType: 'event',
    triggerEvent: 'kernel.proposal.original_flagged',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_original_flag',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng hóa đơn gốc XML cần kiểm tra chỉ dựa trên cờ chênh lệch số liệu và trạng thái chữ ký số. Tuyệt đối không nêu nội dung XML thô, số tiền, mã số thuế hay tự động đảo bút toán.',
        },
      },
      {
        id: 'create_remedy_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Kiểm tra hóa đơn gốc XML cần xử lý',
          description:
            '{{steps.summarize_original_flag.summary}}\nĐề xuất trong Hộp duyệt: {{trigger.original.proposalId}}\nMở đề xuất này trong Hộp duyệt (mục Xử lý hóa đơn gốc) để kiểm tra chênh lệch và chọn hướng xử lý (R3 cần người phê duyệt). Hệ thống không tự động sửa sổ hay đảo bút toán.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_reviewers',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'bank_balance_mismatch_review',
    titleVi: 'Lệch số dư sao kê ngân hàng 112 -> Tóm tắt & tạo việc đối soát',
    titleEn: 'Bank statement balance (112) mismatch -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện tài khoản ngân hàng 112 có số dư lũy kế trên sao kê nhập vào bị lệch so với sổ cái, bỏ qua tài khoản chưa có cột số dư lũy kế. Hệ thống tóm tắt nguyên nhân gợi ý và chỉ số chẩn đoán (có mẫu dự phòng khi tắt AI, không gửi mã tài khoản phụ hay số dư thô cho AI), tạo đầu việc đối soát R1 trước khi khóa sổ cuối tháng và gửi thông báo chỉ kèm liên kết. Không tự động điều chỉnh sổ hay ghi sổ.',
    descriptionEn:
      'Automatically detects 112 bank accounts whose imported statement running balance drifts from the cumulative ledger balance, skipping accounts without running_balance. Summarizes likely cause and diagnostic counts (deterministic fallback when AI is off, excluding account codes and raw balances from AI facts), creates an R1 month-end reconciliation review task, and sends a link-only notice. Zero automatic ledger edits or postings.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.bank.balance_mismatch',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_bank_mismatch',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng lệch số dư sao kê ngân hàng dựa trên mức lệch và chỉ số chẩn đoán. Tuyệt đối không nêu mã tài khoản ngân hàng, số tài khoản, số dư thô hay số tiền.',
        },
      },
      {
        id: 'create_bank_mismatch_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Đối soát lệch số dư TK {{trigger.bankMismatch.accountCode}} ({{trigger.bankMismatch.driftBucketLabel}})',
          description:
            '{{steps.summarize_bank_mismatch.summary}}\nMở Ludy Tài chính (Đối soát ngân hàng) để kiểm tra sao kê ngày {{trigger.bankMismatch.statementDate}}, nguyên nhân gợi ý ({{trigger.bankMismatch.likelyCauseLabel}}) và chứng từ gốc trước khi khóa sổ. Hệ thống không tự động tạo bút toán điều chỉnh hay ghi sổ.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'hr_overtime_cap_warning_review',
    titleVi: 'Cảnh báo trần làm thêm giờ (Điều 107) -> Tạo việc & nhắc nội bộ',
    titleEn: 'Overtime cap warning (Art. 107) -> Review task & link-only notice',
    descriptionVi:
      'Định kỳ tổng hợp số lượng cảnh báo trần làm thêm giờ theo Bộ luật Lao động 2019 Điều 107 (đạt từ 80% hoặc vượt 40h/tháng, 200h-300h/năm, hoặc >12h/ngày kết hợp ca làm). Chỉ dùng số đếm tổng hợp không chứa dữ liệu cá nhân, tự động loại trừ nhân sự đã xóa; tạo đầu việc rà soát nội bộ (R1) và gửi thông báo chỉ kèm liên kết. Không gọi AI, không tự từ chối đơn OT và không tự sửa ca làm.',
    descriptionEn:
      'Periodically aggregates Vietnam Labor Code 2019 Art. 107 overtime cap alerts (>=80% or over 40h/month, 200h-300h/year, or >12h/day combined with shift). Uses strictly non-PII aggregate counts and excludes erased employees; creates a content-free R1 internal review task and dispatches a link-only notice. Zero AI calls, zero auto-rejection of OT, and zero shift edits.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.overtime.cap_warning',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_overtime_cap_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát cảnh báo trần làm thêm giờ (Điều 107 BLLĐ)',
          description:
            'Có cảnh báo nhân sự sắp chạm hoặc vượt giới hạn làm thêm giờ theo Điều 107 BLLĐ 2019 (tháng/năm/12h ngày). Mở Ludy Nhân sự để kiểm tra chi tiết và chủ động điều phối ca làm hoặc phê duyệt thủ công. Thông báo này không chứa tên nhân viên, mã hồ sơ hay số liệu cá nhân; không tự từ chối đơn OT và không tự sửa lịch ca.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'stock_low_reorder_review',
    titleVi: 'Hàng sắp hết theo tốc độ bán 8 tuần -> Tóm tắt & tạo việc rà soát đặt hàng',
    titleEn: 'Low stock by 8-week velocity -> Summary & reorder review task',
    descriptionVi:
      'Định kỳ so sánh tốc độ bán 8 tuần gần nhất với thời gian giao hàng của nhà cung cấp để cảnh báo mặt hàng sắp hết. Hệ thống tóm tắt mức độ khẩn cấp (có mẫu dự phòng khi tắt AI, không gửi mã hàng, tên hàng hay số lượng thô cho AI), tạo đầu việc rà soát đặt hàng R1 và gửi thông báo chỉ kèm liên kết. Không tự tạo đơn đặt hàng hay gửi email/Zalo cho nhà cung cấp.',
    descriptionEn:
      'Periodically compares 8-week sales velocity against supplier lead days to flag low-stock items. Summarizes urgency (deterministic fallback when AI is off, excluding item names, SKU codes, and raw quantities from AI facts), creates an R1 reorder review task, and sends a link-only notice. Zero automatic purchase orders or outbound supplier emails/Zalo messages.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.stock.low',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_stock_low',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn mức độ cảnh báo sắp hết hàng dựa trên số ngày tồn kho dự kiến và thời gian giao hàng. Tuyệt đối không nêu mã hàng, tên hàng, tên nhà cung cấp hay số lượng thô.',
        },
      },
      {
        id: 'create_stock_low_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát đặt hàng lại {{trigger.stockLow.itemCode}} ({{trigger.stockLow.bucketLabel}})',
          description:
            '{{steps.summarize_stock_low.summary}}\nMặt hàng: {{trigger.stockLow.itemName}} ({{trigger.stockLow.itemCode}}). Tồn kho: {{trigger.stockLow.onHand}} {{trigger.stockLow.unit}}, bán TB: {{trigger.stockLow.dailyOut}}/ngày, còn khoảng {{trigger.stockLow.coverDays}} ngày (thời gian giao hàng {{trigger.stockLow.leadDays}} ngày). Đề xuất đặt thử: {{trigger.stockLow.suggestedQuantity}} {{trigger.stockLow.unit}}. Mở Ludy Tài chính (Hàng hóa / Sắp hết hàng) để kiểm tra nhà cung cấp và tự lập đơn đặt hàng. Hệ thống không tự tạo đơn đặt hàng hay gửi email/Zalo cho nhà cung cấp.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'fx_revaluation_review',
    titleVi: 'Đánh giá lại tỷ giá cuối kỳ (TT133/TT99) -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Period-end FX revaluation (TT133/TT99) -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện các ngoại tệ (USD, EUR, JPY...) có công nợ phải thu/phải trả chưa tất toán cần đánh giá lại chênh lệch tỷ giá cuối kỳ. Hệ thống chỉ tổng hợp số lượng và số dư theo loại tiền (không nêu tên đối tác, mã đối tác hay chi tiết từng hóa đơn; có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát R1 để kế toán bổ sung số dư tiền gửi ngoại tệ và tỷ giá ngân hàng rồi tự duyệt bút toán, và gửi thông báo chỉ kèm liên kết. Không tự động ghi sổ bút toán chênh lệch tỷ giá hay gửi ra ngoài.',
    descriptionEn:
      'Automatically detects foreign currencies (USD, EUR, JPY, etc.) with open AR/AP balances requiring period-end unrealized FX revaluation review. Aggregates counts and totals by currency only (zero party names, party IDs, or individual invoice details; deterministic fallback when AI is off), creates an R1 review task so the accountant can add FX cash/bank balances and bank transfer rates before manual voucher approval, and sends a link-only notice. Zero automatic FX voucher posting or outbound sends.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.fx.revaluation_due',
    triggerConfig: { leadDays: 5, graceDaysAfter: 5 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_fx_revaluation',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình đánh giá lại chênh lệch tỷ giá cuối kỳ chỉ dựa trên loại tiền, chế độ kế toán và số lượng khoản mục tổng hợp. Tuyệt đối không nêu tên đối tác, mã đối tác, số hóa đơn, số tiền hay đề xuất tự động ghi sổ.',
        },
      },
      {
        id: 'create_fx_revaluation_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title:
            'Rà soát đánh giá lại tỷ giá {{trigger.fxReval.currency}} kỳ {{trigger.fxReval.period}}',
          description:
            '{{steps.summarize_fx_revaluation.summary}}\nMở Ludy Tài chính (Tổng quan kế toán -> Đánh giá lại tỷ giá) để bổ sung số dư tiền mặt/ngân hàng ngoại tệ (TK 1112/1122), nhập tỷ giá chuyển khoản trung bình của ngân hàng giao dịch và lập bút toán chờ phê duyệt thủ công. Hệ thống không tự động ghi sổ bút toán chênh lệch tỷ giá.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'shift_staffing_gap_review',
    titleVi: 'Thiếu nhân sự theo định biên ca chi nhánh -> Tạo việc & nhắc nội bộ',
    titleEn: 'Branch shift staffing gap alert -> Review task & link-only notice',
    descriptionVi:
      'Định kỳ kiểm tra lịch ca tuần hiện tại so với định biên nhân sự của từng chi nhánh và bộ phận. Chỉ dùng số đếm tổng hợp không chứa dữ liệu cá nhân (không chứa tên ứng viên, mã nhân viên hay tên chi nhánh); tạo đầu việc rà soát nội bộ (R1) không chứa nội dung cá nhân và gửi thông báo chỉ kèm liên kết. Không gọi AI, không tự sửa lịch ca và không gửi tin nhắn ra ngoài.',
    descriptionEn:
      'Periodically checks the current week shift schedule against branch and department staffing targets. Uses strictly non-PII aggregate counts (zero candidate names, zero employee IDs); creates a content-free R1 internal review task and dispatches a link-only notice. Zero AI calls, zero shift mutations, and zero outbound messages.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.shift.staffing_gap',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_shift_staffing_gap_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát thiếu nhân sự theo định biên ca trong tuần',
          description:
            'Có ca làm việc trong tuần hiện tại thấp hơn định biên tối thiểu hoặc mục tiêu tại một hoặc nhiều chi nhánh. Mở Ludy Nhân sự (Lịch ca / Thiếu nhân sự chi nhánh) để xem chi tiết và chủ động điều phối nhân sự. Thông báo này không chứa tên nhân viên, mã hồ sơ hay tên chi nhánh; không tự sửa lịch ca và không gửi tin nhắn ra ngoài.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'leave_carryover_expiring_review',
    titleVi: 'Phép năm chuyển tiếp sắp hết hạn quý 1 -> Tạo việc rà soát & nhắc nội bộ',
    titleEn: 'Q1 annual leave carryover expiring soon -> Review task & link-only notice',
    descriptionVi:
      'Định kỳ kiểm tra các bản ghi chuyển phép năm đã chốt sắp đến hạn hết hạn trong quý 1 sau khi trừ số ngày nghỉ phép năm đã duyệt trước hạn. Chỉ dùng số đếm tổng hợp và mức cảnh báo không chứa dữ liệu cá nhân (không chứa tên nhân viên, mã nhân viên, mức lương hay số ngày phép từng người); việc đánh giá dữ liệu chỉ dành cho quản trị viên. Tạo đầu việc rà soát nội bộ (R1) không chứa nội dung cá nhân và gửi thông báo chỉ kèm liên kết cho quản trị viên. Không gọi AI, không tự động hết hạn hay chi trả phép, và không gửi tin nhắn ra ngoài.',
    descriptionEn:
      'Periodically checks committed annual leave carryover entries approaching Q1 expiry after deducting approved annual leave taken before the expiry month. Uses strictly non-PII aggregate counts and urgency buckets (zero employee names, zero employee UUIDs, zero salaries, zero individual day balances); alert evaluation is restricted to owners and admins. Creates a content-free R1 internal review task and dispatches a link-only notice to owners and admins. Zero AI calls, zero auto-expiry or payout, and zero outbound messages.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.leave.carryover_expiring',
    triggerConfig: { horizonDays: 30 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_carryover_expiry_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát phép năm chuyển tiếp sắp hết hạn quý 1',
          description:
            'Có bản ghi chuyển phép năm đã chốt còn ngày chưa sử dụng sắp đến hạn hoặc đã quá hạn xử lý. Mở Ludy Nhân sự (Chấm công -> Chuyển phép năm) để rà soát và quyết định thủ công. Thông báo này không chứa tên nhân viên, mã hồ sơ, lương hay số ngày phép cá nhân; hệ thống không tự động hết hạn phép, không tự lập chi trả và không gửi tin nhắn ra ngoài.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'compliance_doc_expiring_review',
    titleVi: 'Chứng chỉ & hồ sơ nhân sự sắp hết hạn / còn thiếu -> Tạo việc rà soát & nhắc nội bộ',
    titleEn: 'Compliance certificates & onboarding docs expiring/missing -> Review task & link-only notice',
    descriptionVi:
      'Định kỳ kiểm tra chứng chỉ, giấy phép, khám sức khỏe sắp/quá hạn và hồ sơ hội nhập bắt buộc còn thiếu. Chỉ dùng số đếm tổng hợp không chứa PII (không tên, mã NV, CCCD, tên tệp); chỉ chủ sở hữu/quản trị viên đánh giá. Tạo việc rà soát nội bộ (R1) không nội dung cá nhân và gửi thông báo chỉ kèm liên kết. Không gọi AI, không tự thu hồi/chấm dứt hợp đồng, không gửi ra ngoài.',
    descriptionEn:
      'Checks active employee certificates, work permits, health checks near/past expiry, and missing mandatory onboarding docs. Uses non-PII aggregate counts and buckets only (no names, UUIDs, CCCDs, file names); owner/admin evaluation only. Creates a content-free R1 review task and link-only notice. Zero AI calls, zero auto-revoke or termination, zero outbound sends.',
    category: 'operations_hr',
    triggerType: 'schedule',
    triggerEvent: 'hr.compliance_doc.expiring_soon',
    triggerConfig: { horizonDays: 30 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['hr'],
    hasAiStep: false,
    buildSteps: (d) => [
      {
        id: 'create_compliance_doc_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát chứng chỉ và hồ sơ nhân sự sắp hết hạn hoặc còn thiếu',
          description:
            'Có chứng chỉ, tài liệu tuân thủ sắp hết hạn/đã quá hạn hoặc hồ sơ hội nhập bắt buộc còn thiếu trong pháp nhân. Mở Ludy Nhân sự (Chứng chỉ & Đào tạo / Hồ sơ tài liệu nhân sự) để rà soát và xử lý thủ công. Thông báo này không chứa tên nhân viên, mã hồ sơ, số CCCD hay tên tệp; hệ thống không tự động thu hồi chứng chỉ, không chấm dứt hợp đồng và không gửi tin nhắn ra ngoài.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'depreciation_due_review',
    titleVi: 'Khấu hao TSCĐ & phân bổ CCDC đến hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Fixed asset & prepaid depreciation due -> Summary & review task',
    descriptionVi:
      'Tự động kiểm tra hàng tháng các tài sản cố định (TK 214/1510) và chi phí trả trước/CCDC (TK 242/1300) đến hạn khấu hao hoặc có cảnh báo bất thường (thiếu thời gian sử dụng, hụt kỳ trước, thanh lý giữa tháng). Hệ thống chỉ tổng hợp số lượng và tổng số tiền (không nêu tên tài sản, mã tài sản hay thông tin nhà cung cấp; có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát R1 để kế toán kiểm tra trước khi lập đề xuất duyệt thủ công, và gửi thông báo chỉ kèm liên kết. Không tự động ghi sổ bút toán khấu hao hay gửi ra ngoài.',
    descriptionEn:
      'Automatically checks monthly fixed assets (TK 214/1510) and prepaid costs (TK 242/1300) that are due for depreciation or flagged with pre-flight anomalies (missing useful life, prior-month gaps, mid-month disposal). Aggregates counts and totals only (zero asset names, asset IDs, or supplier details; deterministic fallback when AI is off), creates an R1 review task so the accountant can verify before manual approval, and sends a link-only notice. Zero automatic depreciation voucher posting or outbound sends.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.depreciation.due',
    triggerConfig: { leadDays: 5, graceDaysAfter: 5 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_depreciation_due',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình khấu hao TSCĐ (TK 214/1510) và phân bổ chi phí trả trước (TK 242/1300) chỉ dựa trên kỳ kế toán, chế độ kế toán và số lượng khoản mục tổng hợp. Tuyệt đối không nêu tên tài sản, mã tài sản, nhà cung cấp, số tiền hay đề xuất tự động ghi sổ.',
        },
      },
      {
        id: 'create_depreciation_due_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát khấu hao & phân bổ CCDC kỳ {{trigger.depreciation.month}}',
          description:
            '{{steps.summarize_depreciation_due.summary}}\nMở Ludy Tài chính (Tài sản cố định & CCDC -> Khấu hao hàng tháng) để kiểm tra bảng tính trước khi lập đề xuất bút toán chờ phê duyệt thủ công. Hệ thống không tự động ghi sổ bút toán khấu hao.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'recurring_sales_due_review',
    titleVi: 'Hóa đơn bán hàng định kỳ đến hạn/quá hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Recurring sales invoices due or overdue -> Summary & review task',
    descriptionVi:
      'Tự động kiểm tra các lịch hóa đơn bán hàng định kỳ sắp đến hạn, đến hạn hôm nay, lần chạy lỗi gần đây và hóa đơn nháp chưa phát hành/quá hạn trước kỳ chốt thuế GTGT. Hệ thống chỉ tổng hợp số lượng và tổng số tiền (không nêu tên khách hàng, mã số thuế, mã hóa đơn hay mô tả dòng hàng; có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát R1 để kế toán kiểm tra trước khi phát hành thủ công, và gửi thông báo chỉ kèm liên kết. Không tự động phát hành hóa đơn hay gửi ra ngoài.',
    descriptionEn:
      'Automatically checks recurring sales invoice schedules due today or within the horizon, recent failed runs, and unissued or overdue draft invoices before the VAT cutoff. Aggregates counts and totals only (zero customer names, tax codes, invoice IDs, or line descriptions; deterministic fallback when AI is off), creates an R1 review task so the accountant can verify before manual issuance, and sends a link-only notice. Zero automatic invoice issuance or outbound sends.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.recurring_sales.due',
    triggerConfig: { horizonDays: 14 },
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_recurring_sales_due',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình hóa đơn bán hàng định kỳ đến hạn hoặc quá hạn trước kỳ chốt thuế GTGT chỉ dựa trên kỳ, mức ưu tiên và số lượng tổng hợp. Tuyệt đối không nêu tên khách hàng, mã số thuế, mã hóa đơn, mô tả dòng hàng, số tiền hay đề xuất tự động phát hành.',
        },
      },
      {
        id: 'create_recurring_sales_due_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát hóa đơn bán hàng định kỳ kỳ {{trigger.recurringSales.period}}',
          description:
            '{{steps.summarize_recurring_sales_due.summary}}\nMở Ludy Tài chính (Hóa đơn bán hàng định kỳ) để kiểm tra lịch và hóa đơn nháp trước khi phát hành thủ công. Hệ thống không tự động phát hành hóa đơn hay gửi ra ngoài.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'stock_lot_expiring_soon_review',
    titleVi: 'Lô hàng hết hạn/cận hạn (FEFO) -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Expired or expiring inventory lots (FEFO) -> Summary & review task',
    descriptionVi:
      'Tự động rà soát các lô hàng đã hết hạn và cận hạn sử dụng theo nguyên tắc FEFO cho bán lẻ, F&B, phòng khám và mỹ phẩm. Hệ thống chỉ tổng hợp số lượng lô hết hạn, lô cận hạn và số ngày cảnh báo (không nêu tên nhà cung cấp, mã lô, tên mặt hàng hay mã định danh nội bộ; có mẫu dự phòng khi tắt AI), tạo đầu việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động xuất hủy hay điều chỉnh tồn kho.',
    descriptionEn:
      'Automatically checks expired and expiring-soon inventory lots under FEFO for retail, F&B, clinic, and cosmetics SMEs. Aggregates expired count, expiring count, and warning days only (zero supplier names, lot codes, item names, or internal UUIDs; deterministic fallback when AI is off), creates an R1 review task, and sends a link-only notice. Zero automatic write-offs or stock mutations.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.stock_lot.expiring_soon',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_stock_lot_expiring',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình lô hàng hết hạn hoặc cận hạn theo nguyên tắc FEFO chỉ dựa trên kỳ, mức ưu tiên, số ngày cảnh báo và số lượng tổng hợp. Tuyệt đối không nêu tên nhà cung cấp, mã lô, tên mặt hàng, mã định danh nội bộ hay đề xuất tự động xuất hủy tồn kho.',
        },
      },
      {
        id: 'create_stock_lot_expiring_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát lô hàng cận hạn/hết hạn FEFO kỳ {{trigger.stockLot.period}}',
          description:
            '{{steps.summarize_stock_lot_expiring.summary}}\nMở Ludy Tài chính (Kho hàng / Lô & hạn sử dụng) để kiểm tra và xử lý theo thứ tự FEFO. Hệ thống không tự động xuất hủy hay điều chỉnh tồn kho.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'fct_unassessed_due_review',
    titleVi: 'Hóa đơn ngoại tệ chưa tính thuế nhà thầu (01/NTNN) -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Unassessed foreign-currency invoices (FCT 01/NTNN) -> Summary & review task',
    descriptionVi:
      'Tự động rà soát hóa đơn ngoại tệ chưa tính thuế nhà thầu (TT 103/2014, mẫu 01/NTNN), bản tính nháp chưa hạch toán và thiếu biên lai nộp 01/NTNN cho kỳ đã đóng. AI và bản dự phòng chỉ dùng số lượng tổng hợp (không nêu tên NCC, MST, mã hóa đơn, số tiền hay nội dung tự do), tạo đầu việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động hạch toán TK 33382 hay nộp tờ khai.',
    descriptionEn:
      'Automatically checks unassessed foreign-currency vendor invoices for Foreign Contractor Tax (Circular 103/2014, Form 01/NTNN), draft assessments awaiting posting, and missing 01/NTNN receipts for closed periods. AI and deterministic fallback use aggregate counts only (zero supplier names, tax codes, invoice IDs, totals, or free text), create an R1 review task, and send a link-only notice. Zero automatic TK 33382 posting or e-filing.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.fct.unassessed_due',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_fct_unassessed_due',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình thuế nhà thầu nước ngoài (TT 103/2014, mẫu 01/NTNN) chỉ dựa trên kỳ, mức ưu tiên, tài khoản 33382, trạng thái biên lai và số lượng tổng hợp. Tuyệt đối không nêu tên nhà cung cấp, mã số thuế, mã hóa đơn, số tiền hay đề xuất tự động hạch toán hoặc nộp tờ khai.',
        },
      },
      {
        id: 'create_fct_unassessed_due_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát thuế nhà thầu nước ngoài (01/NTNN) kỳ {{trigger.fct.period}}',
          description:
            '{{steps.summarize_fct_unassessed_due.summary}}\nMở Ludy Tài chính (Thuế nhà thầu 01/NTNN) để lập bản tính, trình duyệt bút toán TK 33382 và tải biên lai nộp tờ khai. Hệ thống không tự động hạch toán hay nộp tờ khai.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'missing_invoices_review',
    titleVi: 'Hóa đơn mua vào còn thiếu hoặc chênh lệch trên cổng thuế -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Missing or mismatched purchase invoices on tax portal -> Summary & review task',
    descriptionVi:
      'Tự động rà soát hóa đơn mua vào trên cổng thuế còn thiếu hoặc chênh lệch số tiền trong các kỳ đang hoạt động trước khi kê khai GTGT. AI và bản dự phòng chỉ dùng số lượng tổng hợp (không nêu tên người bán, MST, số hóa đơn, số tiền hay nội dung tự do), tạo đầu việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi email hay hạch toán.',
    descriptionEn:
      'Automatically checks active VAT periods when portal-listed purchase invoices remain missing or mismatched before filing. AI and deterministic fallback use aggregate counts only (zero seller names, tax codes, invoice numbers, totals, or free text), create an R1 review task, and send a link-only notice. Zero automatic email (missingInvoicesRequest stays human-approved) or posting.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.missing_invoices.detected',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_missing_invoices',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình đối chiếu hóa đơn mua vào trên cổng thuế chỉ dựa trên kỳ, loại cảnh báo, số lượng tổng hợp và cờ kiểm tra. Tuyệt đối không nêu tên người bán, mã số thuế, số hóa đơn, số tiền hay đề xuất tự động gửi email hoặc hạch toán.',
        },
      },
      {
        id: 'create_missing_invoices_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát hóa đơn mua vào còn thiếu/chênh lệch kỳ {{trigger.missingInvoices.period}}',
          description:
            '{{steps.summarize_missing_invoices.summary}}\nMở Ludy Tài chính (Đối chiếu cổng thuế) để kiểm tra danh sách và duyệt gửi yêu cầu bổ sung hóa đơn khi cần. Hệ thống không tự động gửi email hay hạch toán.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'document_request_overdue_review',
    titleVi: 'Yêu cầu chứng từ sao kê quá hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Overdue bank-line document requests -> Summary & review task',
    descriptionVi:
      'Tự động rà soát các yêu cầu bổ sung chứng từ gắn với dòng sao kê đã quá hạn theo nhóm ngày quá hạn (1-3, 4-7, 8+ ngày). AI và bản dự phòng chỉ dùng số lượng tổng hợp và nhóm quá hạn (không nêu tên/email người nhận, ghi chú sao kê hay mã UUID), tạo đầu việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi nhắc nhở hay email.',
    descriptionEn:
      'Automatically checks overdue bank-line-linked document requests grouped by days overdue (1-3, 4-7, 8+ days). AI and deterministic fallback use aggregate counts and day-overdue buckets only (zero recipient names/emails, bank line notes, or UUIDs), create an R1 review task, and send a link-only notice. Zero automatic reminders or emails (finance.document_request.remind stays human-approved).',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.document_request.overdue',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_document_request_overdue',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình yêu cầu chứng từ sao kê quá hạn chỉ dựa trên kỳ, nhóm ngày quá hạn và số lượng tổng hợp. Tuyệt đối không nêu tên/email người nhận, ghi chú dòng sao kê, mã UUID hay đề xuất tự động gửi email hoặc nhắc nhở.',
        },
      },
      {
        id: 'create_document_request_overdue_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát yêu cầu chứng từ quá hạn ({{trigger.documentRequest.bucketLabel}})',
          description:
            '{{steps.summarize_document_request_overdue.summary}}\nMở Ludy Tài chính (Yêu cầu chứng từ) để kiểm tra file đã tải và duyệt thủ công khi cần gửi nhắc nhở. Hệ thống không tự động gửi email hay nhắc nhở.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'seal_cert_expiring_soon_review',
    titleVi: 'Chứng thư niêm phong PDF sắp hết hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'BYO PDF seal certificate expiring soon -> Summary & review task',
    descriptionVi:
      'Rà soát chứng thư niêm phong PDF BYO (PKCS#12 hoặc CSC) sắp hết hạn trong 30 ngày hoặc đã hết hạn theo nhóm (30/14/7 ngày, hết hạn); chế độ tự ký 0đ mặc định luôn im lặng. Chỉ dùng trạng thái, số ngày và nhóm (không đọc số serial, subject, issuer, nhãn, URL CSC hay khóa mã hóa), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự thay đổi cấu hình chứng thư.',
    descriptionEn:
      'Checks BYO PDF sealing certificates (PKCS#12 or CSC) expiring within 30 days or already expired by bucket (d30/d14/d7/expired); the $0 self-signed default stays silent. Uses strictly non-secret status, days remaining, and bucket counts (never serials, subjects, issuers, labels, CSC URLs, credential IDs, hints, or ciphertext), creates an R1 review task, and sends a link-only notice. Never auto-changes certificate config.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.seal_cert.expiring_soon',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['sign'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_seal_cert_expiring',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng hết hạn chứng thư niêm phong PDF (BYO) chỉ dựa trên chế độ (pkcs12/csc), trạng thái hết hạn, số ngày còn lại và nhóm cảnh báo. Tuyệt đối không nêu serial, subject, issuer, nhãn, URL CSC, credential ID, khóa mã hóa hay đề xuất tự động thay đổi cấu hình.',
        },
      },
      {
        id: 'create_seal_cert_expiring_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát chứng thư niêm phong PDF ({{trigger.sealCert.bucketLabel}})',
          description:
            '{{steps.summarize_seal_cert_expiring.summary}}\nMở Cài đặt eSign (Chứng thư niêm phong PDF) để gia hạn hoặc cập nhật chứng thư bằng quyền chủ sở hữu/quản trị viên kèm MFA. Hệ thống không tự động thay đổi cấu hình chứng thư.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'scheduled_send_missed_review',
    titleVi: 'Lịch gửi hồ sơ eSign bị lỡ / thất bại -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Missed or failed eSign scheduled sends -> Summary & review task',
    descriptionVi:
      'Rà soát các hồ sơ eSign nháp có sự kiện scheduled_send_failed gần đây (30 ngày) hoặc quá hạn scheduled_send_at chưa gửi. Loại trừ hoàn toàn hr_contract, meeting_minutes và hồ sơ retained_org_visible = false kể cả với chủ sở hữu/quản trị viên. Chỉ dùng số lượng tổng hợp và nhóm tuổi (không tiêu đề, email, ID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi lại.',
    descriptionEn:
      'Reviews draft eSign envelopes with recent (30d) scheduled_send_failed events or overdue stuck scheduled_send_at times. Strictly excludes hr_contract, meeting_minutes, and retained_org_visible = false envelopes even for owners/admins. Uses aggregate counts and age buckets only (zero titles, emails, or IDs), creates an R1 review task, and sends a link-only notice. Human-approved resend only; zero auto-send.',
    category: 'sales_contracts',
    triggerType: 'schedule',
    triggerEvent: 'sign.scheduled_send.missed',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['sign'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_scheduled_send_missed',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'gm',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng các lịch gửi hồ sơ eSign bị lỡ hoặc thất bại chỉ dựa trên số lượng tổng hợp và nhóm tuổi. Tuyệt đối không nêu tiêu đề hồ sơ, email người ký, mã ID/UUID, nội dung lỗi tự do hay đề xuất tự động gửi lại.',
        },
      },
      {
        id: 'create_scheduled_send_missed_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát lịch gửi hồ sơ eSign ({{trigger.scheduledSend.bucketLabel}})',
          description:
            '{{steps.summarize_scheduled_send_missed.summary}}\nMở ứng dụng eSign (Hồ sơ nháp / Lịch gửi) để kiểm tra và tự gửi lại hoặc hẹn giờ lại khi đã xác nhận. Hệ thống không tự động gửi lại hồ sơ.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'balance_confirmation_disputed_review',
    titleVi: 'Đối chiếu công nợ chênh lệch chưa xử lý -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Unhandled disputed balance confirmations -> Summary & review task',
    descriptionVi:
      'Tự động kiểm tra các yêu cầu xác nhận công nợ (131/331) bị đối tác báo chênh lệch chưa xử lý hoặc phân loại AI bị lỗi/chậm. AI và bản dự phòng chỉ dùng số lượng tổng hợp theo nhóm và TK 131/331 (không nêu tên đối tác, MST, người phản hồi, ghi chú tranh chấp hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi hay hạch toán.',
    descriptionEn:
      'Automatically checks disputed party balance confirmations (131/331) awaiting follow-up or stuck/failed in triage. AI and deterministic fallback use aggregate counts by escalation bucket and direction (131/331) only (zero party names, tax codes, responder names, dispute notes, token hashes, or UUIDs), create an R1 review task, and send a link-only notice. Zero auto-send or auto-posting.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.balance_confirmation.disputed_unhandled',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_bal_conf_disputed',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình hình xác nhận công nợ bị báo chênh lệch chỉ dựa trên kỳ, nhóm mức độ ưu tiên và số lượng tổng hợp theo 131/331. Tuyệt đối không nêu tên đối tác, mã số thuế, người phản hồi, ghi chú chênh lệch, mã UUID hay đề xuất tự động gửi hoặc hạch toán.',
        },
      },
      {
        id: 'create_bal_conf_disputed_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát công nợ chênh lệch ({{trigger.balanceConfirmation.bucketLabel}})',
          description:
            '{{steps.summarize_bal_conf_disputed.summary}}\nMở Ludy Tài chính (Đối chiếu công nợ) để xem chi tiết tranh chấp và xử lý thủ công. Hệ thống không tự động gửi email hay hạch toán.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'einvoice_notice_pending_review',
    titleVi: 'Thông báo sai sót HĐĐT 04/SS chưa xong -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Pending e-invoice 04/SS-HDDT notices -> Summary & review task',
    descriptionVi:
      'Tự động nhắc kế toán VN về hóa đơn điện tử đã phát hành còn thông báo sai sót (chưa gửi người mua hoặc chưa nộp mẫu 04/SS-HĐĐT). Bỏ qua với tổ chức global. AI và bản dự phòng chỉ dùng số lượng tổng hợp theo nhóm ngày tồn, loại trường và trạng thái (không nêu correct_text, tên bên mua, số hóa đơn hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi hay nộp tờ khai.',
    descriptionEn:
      'Automatically reminds VN accountants about issued e-invoices with pending buyer notices or unfiled Form 04/SS-HDDT notices. Skips global localization-pack orgs. AI and deterministic fallback use aggregate counts by aging bucket, error field, and todo state only (zero correct_text, party names, invoice numbers, or UUIDs), create an R1 review task, and send a link-only notice. Zero auto-send or auto-filing.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.einvoice_notice.pending_followup',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_einvoice_notice',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn danh sách kiểm tra kế toán về thông báo sai sót hóa đơn điện tử (mẫu 04/SS-HĐĐT) chỉ dựa trên kỳ, nhóm ngày tồn và số lượng tổng hợp theo loại trường và trạng thái. Tuyệt đối không nêu nội dung sửa (correct_text), tên hay địa chỉ bên mua, mã số thuế, số hóa đơn, mã UUID hay đề xuất tự động gửi email hoặc nộp tờ khai.',
        },
      },
      {
        id: 'create_einvoice_notice_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát thông báo sai sót HĐĐT 04/SS ({{trigger.einvoiceNotice.bucketLabel}})',
          description:
            '{{steps.summarize_einvoice_notice.summary}}\nMở Ludy Tài chính (Hóa đơn điện tử) để kiểm tra và thực hiện thủ công. Hệ thống không tự động gửi email cho người mua hay tự nộp mẫu 04/SS-HĐĐT.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'misa_amis_push_attention_review',
    titleVi: 'Đồng bộ MISA AMIS cần rà soát -> Tóm tắt & tạo việc kiểm tra',
    titleEn: 'MISA AMIS push attention needed -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện các lượt đẩy chứng từ MISA AMIS không rõ kết quả quá 3 ngày, đã gửi quá 24 giờ chưa có phản hồi, lỗi/bị từ chối hoặc kẹt hàng đợi/đang gửi. AI và bản dự phòng chỉ dùng số lượng tổng hợp theo nhóm và loại chứng từ (không nêu lý do lỗi, số hiệu/ID, tên đối tác hay số tiền), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động đẩy lại.',
    descriptionEn:
      'Automatically detects MISA AMIS voucher pushes ambiguous >3 days, sent >24h without answer, failed/refused, or stuck queued/sending. AI and deterministic fallback use aggregate counts by bucket and source type only (zero reason text, org_refid/org_refno, party names, amounts, or row UUIDs), create an R1 review task, and send a link-only notice. Zero auto-retry or auto-push.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.misa_amis_push.attention_needed',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_misa_push_attn',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng đồng bộ chứng từ MISA AMIS cần rà soát chỉ dựa trên kỳ, nhóm mức độ ưu tiên và số lượng tổng hợp theo loại chứng từ. Tuyệt đối không nêu lý do lỗi từ MISA, org_refid, org_refno, tên đối tác, số tiền, mã UUID hay đề xuất tự động đẩy lại.',
        },
      },
      {
        id: 'create_misa_push_attn_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát đồng bộ MISA AMIS ({{trigger.misaAmisPush.bucketLabel}})',
          description:
            '{{steps.summarize_misa_push_attn.summary}}\nMở Ludy Tài chính (Đồng bộ MISA AMIS) để kiểm tra trên AMIS trước khi xác nhận xử lý. Hệ thống không tự động thử lại hay đẩy lại chứng từ.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'bank_feed_sync_attention_review',
    titleVi: 'Nguồn sao kê ngân hàng cần rà soát -> Tóm tắt & tạo việc kiểm tra',
    titleEn: 'Bank feed sync attention -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện kết nối nguồn sao kê ngân hàng lỗi xác thực/cấu hình/đọc trang, gián đoạn tạm thời hoặc quá hạn đồng bộ trên 2 ngày (hoặc chưa từng đồng bộ). AI và bản dự phòng chỉ dùng số lượng tổng hợp theo nhóm trạng thái (không nêu số tài khoản, mã kết nối hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Chủ sở hữu hoặc quản trị viên tự kết nối lại thông tin xác thực.',
    descriptionEn:
      'Automatically detects mapped bank feeds with auth/config/page failures, transient rate-limit/upstream errors, or stale/never-synced status over 2 days. AI and deterministic fallback use closed outcome-bucket counts only (zero bank_account, external_account_id, account_number, or UUIDs), create an R1 review task, and send a link-only notice. Reconnecting credentials stays human owner/admin work.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.bank_feed.sync_attention',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_bank_feed_sync',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng đồng bộ nguồn sao kê ngân hàng cần rà soát chỉ dựa trên kỳ, nhóm mức độ ưu tiên và số lượng tổng hợp theo từng nguyên nhân. Tuyệt đối không nêu số tài khoản ngân hàng, mã tài khoản ngoài, mã kết nối, tên hiển thị, mã UUID hay đề xuất tự động kết nối lại.',
        },
      },
      {
        id: 'create_bank_feed_sync_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát đồng bộ sao kê ngân hàng ({{trigger.bankFeed.bucketLabel}})',
          description:
            '{{steps.summarize_bank_feed_sync.summary}}\nMở Cài đặt > Kết nối để kiểm tra hoặc chủ sở hữu/quản trị viên kết nối lại nguồn giao dịch ngân hàng. Hệ thống không tự động kết nối lại hay sửa đổi chứng từ.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'einvoice_draft_attention_review',
    titleVi: 'HĐĐT bán ra lỗi hoặc kẹt -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Sales e-invoice drafts stuck or failed -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện hóa đơn điện tử bán ra (VN) bị lỗi/từ chối, bản nháp bị trả về kèm mã lỗi, kẹt gửi/chờ quá 30 phút hoặc đã phát hành quá 6 giờ nhưng thiếu XML đã ký. AI và bản dự phòng chỉ dùng số lượng tổng hợp (không nêu MST, tên/email người mua, số tiền, mã lỗi chi tiết hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động phát hành hay thử lại.',
    descriptionEn:
      'Automatically detects VN sales e-invoice drafts that are failed/rejected, released back to draft with an error code, stuck submitting/pending >30 minutes, or issued >6 hours missing signed XML. AI and deterministic fallback use aggregate counts only (zero tax codes, buyer names/emails, amounts, error codes, or UUIDs), create an R1 review task, and send a link-only notice. Zero auto-issue or auto-retry.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.einvoice_draft.stuck_or_failed',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_einv_draft_health',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng hóa đơn điện tử bán ra (VN) cần rà soát chỉ dựa trên kỳ, nhóm mức độ ưu tiên và số lượng tổng hợp. Tuyệt đối không nêu mã số thuế, tên/địa chỉ/email người mua, số tiền, mã lỗi chi tiết, số hóa đơn, mã UUID hay đề xuất tự động phát hành lại.',
        },
      },
      {
        id: 'create_einv_draft_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát HĐĐT bán ra ({{trigger.einvoiceDraft.bucketLabel}})',
          description:
            '{{steps.summarize_einv_draft_health.summary}}\nMở Ludy Tài chính (Hóa đơn bán ra) để kiểm tra và xử lý thủ công. Hệ thống không tự động phát hành hay thử lại hóa đơn.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'stock_count_draft_overdue_review',
    titleVi: 'Phiếu kiểm kê kho nháp quá hạn -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Overdue draft stock counts -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện phiếu kiểm kê kho nháp quá hạn (từ 7 ngày trở lên hoặc thuộc tháng trước) cần xác nhận trước khi khóa sổ kho (sau khi khóa sổ chỉ có thể hủy). AI và bản dự phòng chỉ dùng số lượng tổng hợp theo nhóm tuổi (không nêu ghi chú, số lượng/giá trị hàng hóa hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động xác nhận, hủy hay hạch toán.',
    descriptionEn:
      'Automatically detects draft stock counts overdue by 7+ days or from a prior month that should be confirmed before the month stock is closed (afterwards they can only be cancelled). AI and deterministic fallback use age-bucket counts only (zero notes, amounts, item names, or UUIDs), create an R1 review task, and send a link-only notice. Zero auto-confirm, auto-cancel, or JE posting.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.stock_count.draft_overdue',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_stock_count_overdue',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng phiếu kiểm kê kho ở trạng thái nháp quá hạn chỉ dựa trên kỳ, nhóm tuổi và số lượng tổng hợp. Tuyệt đối không nêu ghi chú, tên hàng hóa, số tiền, tỷ lệ hao hụt, mã kho, mã UUID hay đề xuất tự động xác nhận hoặc hạch toán.',
        },
      },
      {
        id: 'create_stock_count_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát phiếu kiểm kê kho nháp quá hạn ({{trigger.stockCount.bucketLabel}})',
          description:
            '{{steps.summarize_stock_count_overdue.summary}}\nMở Ludy Tài chính (Kiểm kê kho) để đối chiếu và xác nhận bản nháp trước khi khóa sổ kho; các phiếu thuộc kỳ kho đã khóa chỉ có thể hủy. Hệ thống không tự động xác nhận hay ghi nhận bút toán.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
  {
    templateKey: 'disbursement_batch_attention_review',
    titleVi: 'Lô chi hộ cần chú ý -> Tóm tắt & tạo việc rà soát',
    titleEn: 'Disbursement batches needing attention -> Summary & review task',
    descriptionVi:
      'Tự động phát hiện lô chi hộ nhà cung cấp ở trạng thái mơ hồ, thất bại, hoàn tất một phần hoặc kẹt chờ gửi/đang gửi. AI và bản dự phòng chỉ dùng số lượng và tổng tiền VND theo nhóm trạng thái (không nêu tên NCC, số tài khoản, mã tham chiếu, lý do lỗi hay UUID), tạo việc rà soát R1 và gửi thông báo chỉ kèm liên kết. Không tự động gửi lại, hủy hay hạch toán.',
    descriptionEn:
      'Automatically detects supplier disbursement batches in ambiguous, failed, partial, or stuck queued/submitting states. AI and deterministic fallback use status-bucket counts and VND totals only (zero vendor names, bank accounts, references, error text, or UUIDs), create an R1 review task, and send a link-only notice. Zero auto-dispatch, auto-cancel, or JE posting.',
    category: 'finance_ar',
    triggerType: 'schedule',
    triggerEvent: 'finance.disbursement_batch.attention_needed',
    triggerConfig: {},
    conditions: EMPTY_CONDITIONS,
    requiredModules: ['finance'],
    hasAiStep: true,
    buildSteps: (d) => [
      {
        id: 'summarize_disbursement_attention',
        kind: 'ai',
        actionType: 'ai.summarize',
        onAiUnavailable: 'use_deterministic_fallback',
        config: {
          coworkerKey: 'finance',
          language: 'vi',
          instruction:
            'Tóm tắt ngắn gọn tình trạng lô chi hộ nhà cung cấp cần rà soát chỉ dựa trên kỳ, nhóm trạng thái, số lượng lô và tổng tiền VND tổng hợp. Tuyệt đối không nêu tên nhà cung cấp, số tài khoản ngân hàng, mã tham chiếu, lý do lỗi, mã UUID hay đề xuất tự động gửi lại, hủy hoặc hạch toán.',
        },
      },
      {
        id: 'create_disbursement_review_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: {
          title: 'Rà soát lô chi hộ cần chú ý ({{trigger.disbursementBatch.bucketLabel}})',
          description:
            '{{steps.summarize_disbursement_attention.summary}}\nMở Ludy Tài chính (Chi hộ nhà cung cấp) để kiểm tra và đối soát thủ công từng lô chi hộ. Hệ thống không tự động gửi lại, hủy hay ghi nhận bút toán.',
          ...(d.assigneePositionId ? { assigneePositionId: d.assigneePositionId } : {}),
        },
      },
      {
        id: 'notify_owners',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: {
          kind: 'kernel.flow_notice',
        },
      },
    ],
  },
];

export const FLOW_STARTER_TEMPLATE_BY_KEY: ReadonlyMap<string, FlowTemplateSpec> = new Map(
  FLOW_STARTER_TEMPLATES.map((t) => [t.templateKey, t]),
);
