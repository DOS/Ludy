// SPDX-License-Identifier: AGPL-3.0-only
// Frontend metadata catalog, curated Vietnamese OPC/SME starter presets, and pure helpers for Ludy Flows UI (#13542, Refs #13365).
import {
  FLOW_AI_ACTIONS,
  FLOW_AUTO_RUN_ACTIONS,
  FLOW_LIMITS,
  FLOW_PROPOSAL_ACTIONS,
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  type FlowAiAction,
  type FlowAllowedAction,
  type FlowAutoRunAction,
  type FlowConditionLeaf,
  type FlowConditionOp,
  type FlowConditions,
  type FlowProposalAction,
  type FlowRisk,
  type FlowRunStatus,
  type FlowStep,
  type FlowStepRunView,
  type FlowTriggerEvent,
  type FlowTriggerType,
  type FlowView,
} from '@ludy/kernel-contract';

export type FlowFieldKind = 'decimal' | 'number' | 'string' | 'boolean';

export interface FlowFieldOption {
  readonly key: string;
  readonly kind: FlowFieldKind;
}

export interface FlowTriggerMeta {
  readonly event: FlowTriggerEvent;
  readonly triggerType: FlowTriggerType;
  readonly module: string;
  readonly confidential: boolean;
  readonly fields: readonly FlowFieldOption[];
}

export interface FlowActionMeta {
  readonly actionType: FlowAllowedAction;
  readonly kind: 'action' | 'ai';
  readonly mode: 'auto' | 'proposal' | 'ai';
  readonly risk: FlowRisk;
  readonly module: string;
  readonly batchEligible: boolean;
  readonly defaultConfig: Readonly<Record<string, unknown>>;
}

export type FlowPresetCategory = 'sales' | 'finance' | 'ops' | 'support';

export interface StarterFlowPreset {
  readonly templateKey: string;
  readonly category: FlowPresetCategory;
  readonly requiredModules: readonly string[];
  readonly triggerType: FlowTriggerType;
  readonly triggerEvent: FlowTriggerEvent;
  readonly conditions: FlowConditions;
  readonly steps: readonly FlowStep[];
  readonly hasAiStep: boolean;
  readonly hasAutoRun: boolean;
  readonly hasProposal: boolean;
}

export const FLOW_TRIGGER_CATALOG: Readonly<Record<FlowTriggerEvent, FlowTriggerMeta>> = {
  'crm.deal.won': {
    event: 'crm.deal.won',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.currency', kind: 'string' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.ownerUserId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
      { key: 'party.hasTaxCode', kind: 'boolean' },
    ],
  },
  'crm.deal.stage_changed': {
    event: 'crm.deal.stage_changed',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.currency', kind: 'string' },
      { key: 'deal.stageKind', kind: 'string' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.fromStageId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
    ],
  },
  'crm.quote.accepted': {
    event: 'crm.quote.accepted',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'quote.id', kind: 'string' },
      { key: 'quote.total', kind: 'decimal' },
      { key: 'quote.currency', kind: 'string' },
      { key: 'deal.id', kind: 'string' },
      { key: 'salesOrder.id', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'crm.booking.scheduled': {
    event: 'crm.booking.scheduled',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'booking.id', kind: 'string' },
      { key: 'booking.eventTypeId', kind: 'string' },
      { key: 'booking.hostUserId', kind: 'string' },
      { key: 'booking.hasDeal', kind: 'boolean' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'crm.booking.cancelled': {
    event: 'crm.booking.cancelled',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'booking.id', kind: 'string' },
      { key: 'booking.eventTypeId', kind: 'string' },
      { key: 'booking.hostUserId', kind: 'string' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'sign.envelope.completed': {
    event: 'sign.envelope.completed',
    triggerType: 'event',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
      { key: 'envelope.hasDeal', kind: 'boolean' },
      { key: 'envelope.hasDeposit', kind: 'boolean' },
    ],
  },
  'finance.payment_collection.received': {
    event: 'finance.payment_collection.received',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'collection.intentId', kind: 'string' },
      { key: 'collection.amount', kind: 'decimal' },
      { key: 'collection.currency', kind: 'string' },
      { key: 'collection.provider', kind: 'string' },
      { key: 'collection.legalEntityId', kind: 'string' },
      { key: 'collection.hasExistingProposal', kind: 'boolean' },
    ],
  },
  'finance.voucher.recorded': {
    event: 'finance.voucher.recorded',
    triggerType: 'event',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'voucher.id', kind: 'string' },
      { key: 'voucher.type', kind: 'string' },
      { key: 'voucher.amount', kind: 'decimal' },
      { key: 'voucher.legalEntityId', kind: 'string' },
    ],
  },
  'projects.task.created': {
    event: 'projects.task.created',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'task.id', kind: 'string' },
      { key: 'task.projectId', kind: 'string' },
      { key: 'task.priority', kind: 'string' },
      { key: 'task.issueType', kind: 'string' },
      { key: 'task.status', kind: 'string' },
      { key: 'task.assigneeUserId', kind: 'string' },
    ],
  },
  'projects.cycle.completed': {
    event: 'projects.cycle.completed',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'cycle.id', kind: 'string' },
      { key: 'cycle.projectId', kind: 'string' },
      { key: 'cycle.completedCount', kind: 'number' },
      { key: 'cycle.totalCount', kind: 'number' },
    ],
  },
  'projects.budget.threshold_crossed': {
    event: 'projects.budget.threshold_crossed',
    triggerType: 'event',
    module: 'projects',
    confidential: false,
    fields: [
      { key: 'budget.projectId', kind: 'string' },
      { key: 'budget.usedPercent', kind: 'number' },
      { key: 'budget.costAlertTier', kind: 'string' },
      { key: 'budget.currency', kind: 'string' },
    ],
  },
  'meetings.minutes.published': {
    event: 'meetings.minutes.published',
    triggerType: 'event',
    module: 'meetings',
    confidential: true,
    fields: [
      { key: 'meeting.id', kind: 'string' },
      { key: 'meeting.actionItemCount', kind: 'number' },
      { key: 'meeting.hasDeal', kind: 'boolean' },
      { key: 'meeting.hasProject', kind: 'boolean' },
      { key: 'meeting.visibility', kind: 'string' },
    ],
  },
  'hr.leave.approved': {
    event: 'hr.leave.approved',
    triggerType: 'event',
    module: 'hr',
    confidential: false,
    fields: [
      { key: 'leave.id', kind: 'string' },
      { key: 'leave.employeeId', kind: 'string' },
      { key: 'leave.daysCount', kind: 'number' },
      { key: 'leave.kind', kind: 'string' },
      { key: 'leave.departmentId', kind: 'string' },
      { key: 'leave.legalEntityId', kind: 'string' },
    ],
  },
  'hr.payslip.published': {
    event: 'hr.payslip.published',
    triggerType: 'event',
    module: 'hr',
    confidential: false,
    fields: [
      { key: 'payroll.runId', kind: 'string' },
      { key: 'payroll.period', kind: 'string' },
      { key: 'payroll.legalEntityId', kind: 'string' },
    ],
  },
  'kernel.conversation.inbound_recorded': {
    event: 'kernel.conversation.inbound_recorded',
    triggerType: 'event',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'conversation.id', kind: 'string' },
      { key: 'conversation.provider', kind: 'string' },
      { key: 'conversation.kind', kind: 'string' },
      { key: 'conversation.isUnassigned', kind: 'boolean' },
      { key: 'conversation.isFirstMessage', kind: 'boolean' },
      { key: 'party.id', kind: 'string' },
      { key: 'party.kind', kind: 'string' },
    ],
  },
  'social.variant.outperforming': {
    event: 'social.variant.outperforming',
    triggerType: 'event',
    module: 'social',
    confidential: false,
    fields: [
      { key: 'variant.id', kind: 'string' },
      { key: 'variant.provider', kind: 'string' },
      { key: 'variant.postId', kind: 'string' },
      { key: 'variant.ratio', kind: 'number' },
    ],
  },
  'crm.deal.stale': {
    event: 'crm.deal.stale',
    triggerType: 'schedule',
    module: 'crm',
    confidential: false,
    fields: [
      { key: 'deal.id', kind: 'string' },
      { key: 'deal.staleDays', kind: 'number' },
      { key: 'deal.amount', kind: 'decimal' },
      { key: 'deal.stageId', kind: 'string' },
      { key: 'deal.ownerUserId', kind: 'string' },
    ],
  },
  'sign.envelope.expiring_soon': {
    event: 'sign.envelope.expiring_soon',
    triggerType: 'schedule',
    module: 'sign',
    confidential: true,
    fields: [
      { key: 'envelope.id', kind: 'string' },
      { key: 'envelope.daysUntilExpiry', kind: 'number' },
      { key: 'envelope.sourceKind', kind: 'string' },
      { key: 'envelope.confidential', kind: 'boolean' },
    ],
  },
  'finance.invoice.overdue': {
    event: 'finance.invoice.overdue',
    triggerType: 'schedule',
    module: 'finance',
    confidential: false,
    fields: [
      { key: 'invoice.id', kind: 'string' },
      { key: 'invoice.overdueDays', kind: 'number' },
      { key: 'invoice.amountDue', kind: 'decimal' },
      { key: 'invoice.currency', kind: 'string' },
      { key: 'invoice.legalEntityId', kind: 'string' },
      { key: 'party.hasZaloConsent', kind: 'boolean' },
    ],
  },
  'schedule.cron': {
    event: 'schedule.cron',
    triggerType: 'schedule',
    module: 'kernel',
    confidential: false,
    fields: [
      { key: 'schedule.weekday', kind: 'number' },
      { key: 'schedule.dayOfMonth', kind: 'number' },
      { key: 'schedule.hour', kind: 'number' },
    ],
  },
};

export const FLOW_ACTION_CATALOG: Readonly<Record<FlowAllowedAction, FlowActionMeta>> = {
  // R0/R1 Auto-run internal actions
  'kernel.flow.create_task': {
    actionType: 'kernel.flow.create_task',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { title: '' },
  },
  'projects.flow.create_task': {
    actionType: 'projects.flow.create_task',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'projects',
    batchEligible: false,
    defaultConfig: { projectId: '', title: '' },
  },
  'projects.flow.create_project_from_template': {
    actionType: 'projects.flow.create_project_from_template',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'projects',
    batchEligible: false,
    defaultConfig: { builtinKey: 'client-onboarding', name: '' },
  },
  'crm.flow.move_deal': {
    actionType: 'crm.flow.move_deal',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { dealId: '{{trigger.deal.id}}', stageId: '' },
  },
  'kernel.flow.assign_conversation': {
    actionType: 'kernel.flow.assign_conversation',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { conversationId: '{{trigger.conversation.id}}', assigneeUserId: '' },
  },
  'kernel.flow.add_conversation_note': {
    actionType: 'kernel.flow.add_conversation_note',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { conversationId: '{{trigger.conversation.id}}', body: '' },
  },
  'kernel.calendar.leave_block_add': {
    actionType: 'kernel.calendar.leave_block_add',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { title: 'OOO', allDay: true },
  },
  'messenger.message.system_post': {
    actionType: 'messenger.message.system_post',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'messenger',
    batchEligible: false,
    defaultConfig: { channelId: '', body: '' },
  },
  'kernel.notification.dispatch': {
    actionType: 'kernel.notification.dispatch',
    kind: 'action',
    mode: 'auto',
    risk: 'R1',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { kind: 'kernel.flow_notice' },
  },

  // R2/R3 Human-approval proposals (NEVER auto-executed; split by SINGLE_APPROVAL_COMMANDS)
  'finance.voucher.record': {
    actionType: 'finance.voucher.record',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.einvoice_draft.create_approved': {
    actionType: 'finance.einvoice_draft.create_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.payment_reminder.send_approved': {
    actionType: 'finance.payment_reminder.send_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'finance',
    batchEligible: true,
    defaultConfig: { payload: {} },
  },
  'finance.einvoice.issue': {
    actionType: 'finance.einvoice.issue',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'finance',
    batchEligible: false,
    defaultConfig: { payload: { draftId: '' } },
  },
  'kernel.conversation.reply_approved': {
    actionType: 'kernel.conversation.reply_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { conversationId: '{{trigger.conversation.id}}', body: '' } },
  },
  'crm.quote.send_approved': {
    actionType: 'crm.quote.send_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { quoteId: '', via: 'link' } },
  },
  'crm.booking.zns_remind_approved': {
    actionType: 'crm.booking.zns_remind_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { bookingId: '{{trigger.booking.id}}' } },
  },
  'crm.order.zns_notify_approved': {
    actionType: 'crm.order.zns_notify_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'crm',
    batchEligible: false,
    defaultConfig: { payload: { orderId: '{{trigger.salesOrder.id}}', noticeType: 'order_confirmed' } },
  },
  'ads.campaign.launch': {
    actionType: 'ads.campaign.launch',
    kind: 'action',
    mode: 'proposal',
    risk: 'R3',
    module: 'ads',
    batchEligible: false,
    defaultConfig: { payload: { draftId: '' } },
  },
  'email.campaign.schedule_approved': {
    actionType: 'email.campaign.schedule_approved',
    kind: 'action',
    mode: 'proposal',
    risk: 'R2',
    module: 'email',
    batchEligible: false,
    defaultConfig: { payload: { campaignId: '' } },
  },

  // Metered zero-tool AI steps
  'ai.classify': {
    actionType: 'ai.classify',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { allowedLabels: ['sales', 'support', 'billing'] },
  },
  'ai.extract': {
    actionType: 'ai.extract',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { fields: ['summary', 'deadline'] },
  },
  'ai.summarize': {
    actionType: 'ai.summarize',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { language: 'vi' },
  },
  'ai.draft': {
    actionType: 'ai.draft',
    kind: 'ai',
    mode: 'ai',
    risk: 'R0',
    module: 'kernel',
    batchEligible: false,
    defaultConfig: { language: 'vi' },
  },
};

// Proposal actions backed by merged Slice 1b FLOW_PROPOSAL_PREPARERS & approval policies that can be fully configured in the linear builder.
// Note: crm.quote.send_approved requires a draft quote and is excluded until a draft-quote trigger lands (Slice 2).
export const BUILDER_EXECUTABLE_PROPOSAL_ACTIONS: readonly FlowProposalAction[] = [
  'kernel.conversation.reply_approved',
  'crm.booking.zns_remind_approved',
  'crm.order.zns_notify_approved',
  'email.campaign.schedule_approved',
] as const;

// Triggers that implement live sample loading in kernel.flow.dry_run (loadDryRunSamples in packages/kernel/src/automation-flows.ts).
export const DRY_RUN_SUPPORTED_TRIGGERS: ReadonlySet<string> = new Set([
  'crm.deal.won',
  'crm.deal.stage_changed',
  'crm.deal.stale',
  'crm.quote.accepted',
  'hr.leave.approved',
  'finance.voucher.recorded',
  'kernel.conversation.inbound_recorded',
]);

// Curated Vietnamese OPC/SME presets strictly backed by merged Slice 1b event triggers, R0/R1 adapters, and FLOW_PROPOSAL_PREPARERS.
export const STARTER_FLOW_PRESETS: readonly StarterFlowPreset[] = [
  {
    templateKey: 'deal_won_handoff',
    category: 'sales',
    requiredModules: ['crm'],
    triggerType: 'event',
    triggerEvent: 'crm.deal.won',
    conditions: { combinator: 'and', rules: [] },
    steps: [
      {
        id: 'kickoff_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Triển khai hợp đồng {{trigger.deal.id}}' },
      },
      {
        id: 'notify_team',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'quote_accepted_kickoff',
    category: 'sales',
    requiredModules: ['crm'],
    triggerType: 'event',
    triggerEvent: 'crm.quote.accepted',
    conditions: { combinator: 'and', rules: [] },
    steps: [
      {
        id: 'kickoff_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Chuẩn bị triển khai báo giá {{trigger.quote.id}}' },
      },
      {
        id: 'order_zns_proposal',
        kind: 'action',
        actionType: 'crm.order.zns_notify_approved',
        config: {
          title: 'Đề xuất gửi ZNS xác nhận đơn hàng từ báo giá',
          payload: {
            orderId: '{{trigger.salesOrder.id}}',
            noticeType: 'order_confirmed',
          },
        },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: true,
  },
  {
    templateKey: 'esign_signed_close_notify',
    category: 'sales',
    requiredModules: ['sign'],
    triggerType: 'event',
    triggerEvent: 'sign.envelope.completed',
    conditions: { combinator: 'and', rules: [] },
    steps: [
      {
        id: 'post_sign_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Kiểm tra và lưu hồ sơ eSign đã hoàn tất' },
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'payment_received_alert',
    category: 'finance',
    requiredModules: ['finance'],
    triggerType: 'event',
    triggerEvent: 'finance.payment_collection.received',
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'collection.hasExistingProposal', op: 'eq', value: false }],
    },
    steps: [
      {
        id: 'notify_finance',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
      {
        id: 'reconcile_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Đối chiếu khoản tiền mới về tài khoản' },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'hr_leave_calendar_block',
    category: 'ops',
    requiredModules: ['hr'],
    triggerType: 'event',
    triggerEvent: 'hr.leave.approved',
    conditions: { combinator: 'and', rules: [] },
    steps: [
      {
        id: 'block_calendar',
        kind: 'action',
        actionType: 'kernel.calendar.leave_block_add',
        config: { title: 'Nghỉ phép (OOO)', allDay: true },
      },
      {
        id: 'notify_lead',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'meeting_minutes_followup_tasks',
    category: 'ops',
    requiredModules: ['meetings'],
    triggerType: 'event',
    triggerEvent: 'meetings.minutes.published',
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'meeting.actionItemCount', op: 'gt', value: 0 }],
    },
    steps: [
      {
        id: 'followup_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Theo dõi đầu việc sau cuộc họp' },
      },
      {
        id: 'notify_attendees',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    hasAiStep: false,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'project_budget_80pct_alert',
    category: 'ops',
    requiredModules: ['projects'],
    triggerType: 'event',
    triggerEvent: 'projects.budget.threshold_crossed',
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'budget.usedPercent', op: 'gte', value: 80 }],
    },
    steps: [
      {
        id: 'summarize_budget',
        kind: 'ai',
        actionType: 'ai.summarize',
        config: { language: 'vi', coworker: 'gm' },
        onAiUnavailable: 'use_deterministic_fallback',
      },
      {
        id: 'notify_owner',
        kind: 'action',
        actionType: 'kernel.notification.dispatch',
        config: { kind: 'kernel.flow_notice' },
      },
    ],
    hasAiStep: true,
    hasAutoRun: true,
    hasProposal: false,
  },
  {
    templateKey: 'inbound_message_triage_reply',
    category: 'support',
    requiredModules: ['crm'],
    triggerType: 'event',
    triggerEvent: 'kernel.conversation.inbound_recorded',
    conditions: {
      combinator: 'and',
      rules: [{ kind: 'rule', field: 'conversation.isFirstMessage', op: 'eq', value: true }],
    },
    steps: [
      {
        id: 'classify_msg',
        kind: 'ai',
        actionType: 'ai.classify',
        config: { allowedLabels: ['sales', 'support', 'billing'] },
        onAiUnavailable: 'use_deterministic_fallback',
      },
      {
        id: 'internal_note',
        kind: 'action',
        actionType: 'kernel.flow.add_conversation_note',
        config: {
          conversationId: '{{trigger.conversation.id}}',
          body: 'Phân loại tự động: {{steps.classify_msg.label}}',
        },
      },
      {
        id: 'reply_proposal',
        kind: 'action',
        actionType: 'kernel.conversation.reply_approved',
        config: {
          title: 'Đề xuất trả lời tin nhắn khách hàng mới',
          payload: {
            conversationId: '{{trigger.conversation.id}}',
            body: 'Cảm ơn bạn đã liên hệ. Đội ngũ sẽ phản hồi sớm nhất.',
          },
        },
      },
    ],
    hasAiStep: true,
    hasAutoRun: true,
    hasProposal: true,
  },
  {
    templateKey: 'booking_scheduled_prep_brief',
    category: 'support',
    requiredModules: ['crm'],
    triggerType: 'event',
    triggerEvent: 'crm.booking.scheduled',
    conditions: { combinator: 'and', rules: [] },
    steps: [
      {
        id: 'prep_brief',
        kind: 'ai',
        actionType: 'ai.summarize',
        config: { language: 'vi', coworker: 'sales' },
        onAiUnavailable: 'use_deterministic_fallback',
      },
      {
        id: 'prep_task',
        kind: 'action',
        actionType: 'kernel.flow.create_task',
        config: { title: 'Chuẩn bị lịch hẹn {{trigger.booking.id}}' },
      },
      {
        id: 'booking_zns_proposal',
        kind: 'action',
        actionType: 'crm.booking.zns_remind_approved',
        config: {
          title: 'Đề xuất gửi ZNS nhắc lịch hẹn cho khách',
          payload: {
            bookingId: '{{trigger.booking.id}}',
          },
        },
      },
    ],
    hasAiStep: true,
    hasAutoRun: true,
    hasProposal: true,
  },
];

export type FlowDisplayStatus = 'enabled' | 'paused' | 'error' | 'draft' | 'archived';

export function deriveFlowDisplayStatus(
  flow: Pick<FlowView, 'status' | 'pausedReason' | 'consecutiveFails'>,
): FlowDisplayStatus {
  if (flow.status === 'archived') return 'archived';
  if (flow.status === 'enabled') {
    return flow.consecutiveFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS ? 'error' : 'enabled';
  }
  if (flow.status === 'paused') {
    if (
      flow.pausedReason === 'consecutive_failures' ||
      flow.pausedReason === 'actor_permission_lost' ||
      flow.consecutiveFails >= FLOW_LIMITS.CIRCUIT_BREAKER_CONSECUTIVE_FAILS
    ) {
      return 'error';
    }
    return 'paused';
  }
  return 'draft';
}

export const FLOW_DISPLAY_STATUS_VARIANT: Readonly<
  Record<FlowDisplayStatus, 'success' | 'warning' | 'destructive' | 'secondary'>
> = {
  enabled: 'success',
  paused: 'warning',
  error: 'destructive',
  draft: 'secondary',
  archived: 'secondary',
};

export const FLOW_RUN_STATUS_VARIANT: Readonly<
  Record<FlowRunStatus, 'success' | 'proposal' | 'warning' | 'destructive' | 'secondary' | 'brand'>
> = {
  queued: 'secondary',
  running: 'brand',
  waiting_ai: 'brand',
  succeeded: 'success',
  partial: 'warning',
  waiting_approval: 'proposal',
  skipped: 'secondary',
  failed: 'destructive',
  blocked: 'destructive',
};

export interface FlowRiskSummary {
  readonly maxRisk: FlowRisk;
  readonly autoCount: number;
  readonly proposalCount: number;
  readonly aiCount: number;
  readonly batchProposalCount: number;
  readonly singleProposalCount: number;
}

const RISK_RANK: Readonly<Record<FlowRisk, number>> = { R0: 0, R1: 1, R2: 2, R3: 3 };

export function computeFlowRiskSummary(steps: readonly Pick<FlowStep, 'actionType'>[]): FlowRiskSummary {
  let maxRisk: FlowRisk = 'R0';
  let autoCount = 0;
  let proposalCount = 0;
  let aiCount = 0;
  let batchProposalCount = 0;
  let singleProposalCount = 0;

  for (const step of steps) {
    const meta = FLOW_ACTION_CATALOG[step.actionType];
    if (!meta) continue;
    if (RISK_RANK[meta.risk] > RISK_RANK[maxRisk]) maxRisk = meta.risk;
    if (meta.mode === 'auto') autoCount += 1;
    else if (meta.mode === 'ai') aiCount += 1;
    else {
      proposalCount += 1;
      if (meta.batchEligible) batchProposalCount += 1;
      else singleProposalCount += 1;
    }
  }
  return { maxRisk, autoCount, proposalCount, aiCount, batchProposalCount, singleProposalCount };
}

export function isScheduleTriggerEvent(event: string): boolean {
  return (FLOW_SCHEDULE_TRIGGER_EVENTS as readonly string[]).includes(event);
}

export function isConfidentialTrigger(triggerEvent: string): boolean {
  const meta = FLOW_TRIGGER_CATALOG[triggerEvent as FlowTriggerEvent];
  return meta?.confidential ?? false;
}

export function getAllowedOpsForFieldKind(kind: FlowFieldKind): readonly FlowConditionOp[] {
  switch (kind) {
    case 'decimal':
    case 'number':
      return ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'is_set', 'is_empty'];
    case 'boolean':
      return ['eq', 'neq', 'is_set', 'is_empty'];
    case 'string':
      return ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'starts_with', 'is_set', 'is_empty'];
  }
}

export interface NestedConditionGroup {
  readonly kind: 'group';
  readonly combinator: 'and' | 'or';
  readonly rules: readonly FlowConditionLeaf[];
}

export function extractFlatConditionRules(raw: Record<string, unknown>): {
  combinator: 'and' | 'or';
  rules: FlowConditionLeaf[];
  nestedGroups: NestedConditionGroup[];
} {
  const combinator = raw.combinator === 'or' ? 'or' : 'and';
  const rawRules = Array.isArray(raw.rules) ? raw.rules : [];
  const rules: FlowConditionLeaf[] = [];
  const nestedGroups: NestedConditionGroup[] = [];
  for (const item of rawRules) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (rec.kind === 'rule' && typeof rec.field === 'string' && typeof rec.op === 'string') {
      rules.push({
        kind: 'rule',
        field: rec.field,
        op: rec.op as FlowConditionOp,
        ...(rec.value !== undefined ? { value: rec.value as FlowConditionLeaf['value'] } : {}),
      });
    } else if (rec.kind === 'group' && Array.isArray(rec.rules)) {
      const groupLeaves: FlowConditionLeaf[] = [];
      for (const child of rec.rules) {
        if (!child || typeof child !== 'object') continue;
        const c = child as Record<string, unknown>;
        if (c.kind === 'rule' && typeof c.field === 'string' && typeof c.op === 'string') {
          groupLeaves.push({
            kind: 'rule',
            field: c.field,
            op: c.op as FlowConditionOp,
            ...(c.value !== undefined ? { value: c.value as FlowConditionLeaf['value'] } : {}),
          });
        }
      }
      if (groupLeaves.length > 0) {
        nestedGroups.push({
          kind: 'group',
          combinator: rec.combinator === 'or' ? 'or' : 'and',
          rules: groupLeaves,
        });
      }
    }
  }
  return { combinator, rules, nestedGroups };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FlowStepLinkTarget =
  | { readonly kind: 'proposal'; readonly to: '/$slug/inbox/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'task'; readonly to: '/$slug/tasks/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'project'; readonly to: '/$slug/projects/$id'; readonly params: { slug: string; id: string } }
  | { readonly kind: 'deal'; readonly to: '/$slug/deals/$dealId'; readonly params: { slug: string; dealId: string } };

export function buildStepDeepLink(slug: string, step: FlowStepRunView): FlowStepLinkTarget | null {
  if (step.proposalId && UUID_RE.test(step.proposalId)) {
    return { kind: 'proposal', to: '/$slug/inbox/$id', params: { slug, id: step.proposalId } };
  }
  const out = step.outputSummary;
  if (typeof out.taskId === 'string' && UUID_RE.test(out.taskId)) {
    return { kind: 'task', to: '/$slug/tasks/$id', params: { slug, id: out.taskId } };
  }
  if (typeof out.projectId === 'string' && UUID_RE.test(out.projectId)) {
    return { kind: 'project', to: '/$slug/projects/$id', params: { slug, id: out.projectId } };
  }
  if (typeof out.dealId === 'string' && UUID_RE.test(out.dealId)) {
    return { kind: 'deal', to: '/$slug/deals/$dealId', params: { slug, dealId: out.dealId } };
  }
  return null;
}

export function isAutoRunAction(actionType: string): actionType is FlowAutoRunAction {
  return (FLOW_AUTO_RUN_ACTIONS as readonly string[]).includes(actionType);
}

export function isProposalAction(actionType: string): actionType is FlowProposalAction {
  return (FLOW_PROPOSAL_ACTIONS as readonly string[]).includes(actionType);
}

export function isAiAction(actionType: string): actionType is FlowAiAction {
  return (FLOW_AI_ACTIONS as readonly string[]).includes(actionType);
}

export function flowI18nKey(dotted: string): string {
  return dotted.replaceAll('.', '_');
}

export function formatSummaryEntries(summary: Record<string, unknown>): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const [key, val] of Object.entries(summary)) {
    if (val === null || val === undefined) continue;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      const str = String(val);
      entries.push({ key, value: str.length > 120 ? `${str.slice(0, 117)}...` : str });
    }
  }
  return entries.slice(0, 6);
}
