// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15A Slice 1 (Refs #7007) + Wave 18C Slice 2 (Refs #8595, Epic #8593):
// 14 categorized SME & software automation recipes, plain-language KHI/NEU/THI formatter,
// and pure form-row conversion helpers for multi-condition / multi-action rule editing.
import {
  PROJECT_AUTOMATION_COMMS_MESSAGE_MAX,
  PROJECT_AUTOMATION_SUBTASKS_MAX,
  PROJECT_AUTOMATION_VY_ACTION_TYPES,
  isProjectAutomationMeetingTrigger,
  isProjectAutomationProjectLevelTrigger,
  normalizeSafeHttpsAutomationUrl,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectAutomationConditionField,
  type ProjectAutomationConditionOp,
  type ProjectAutomationGoalHealthValue,
  type ProjectAutomationNotifyTarget,
  type ProjectAutomationRuleCreateInput,
  type ProjectAutomationTaskStatus,
  type ProjectAutomationTriggerConfig,
  type ProjectAutomationTriggerEvent,
  type ProjectColumn,
  type ProjectLabel,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';

export type BuilderActionType = ProjectAutomationAction['type'];

export type AutomationRecipeCategory = 'sla_alerts' | 'client_intake' | 'team_milestones' | 'software_git';
export type AutomationRecipeCategoryFilter = 'all' | AutomationRecipeCategory;

export const AUTOMATION_RECIPE_CATEGORIES: readonly AutomationRecipeCategory[] = [
  'sla_alerts',
  'client_intake',
  'team_milestones',
  'software_git',
] as const;

export const AUTOMATION_RECIPE_CATEGORY_FILTERS: readonly AutomationRecipeCategoryFilter[] = [
  'all',
  ...AUTOMATION_RECIPE_CATEGORIES,
] as const;

export type StarterTemplateId =
  | 'pr_merged_done'
  | 'subtasks_done_complete'
  | 'overdue_escalate'
  | 'triage_vy_suggest'
  | 'urgent_bug_alert'
  | 'cycle_release_notes'
  | 'goal_at_risk_alert'
  | 'cycle_started_kickoff'
  | 'milestone_completed_notify'
  | 'triage_sla_alert'
  | 'overdue_2d_escalate'
  | 'subtasks_done_in_review'
  | 'milestone_done_acceptance_handoff'
  | 'urgent_unassigned_alert'
  | 'due_soon_2d_high_priority_remind'
  | 'custom_field_changed_notify'
  | 'budget_threshold_alert';

export interface ProjectAutomationStarterTemplate {
  readonly id: StarterTemplateId;
  readonly category: AutomationRecipeCategory;
  readonly triggerEvent: ProjectAutomationTriggerEvent;
  readonly triggerConfig?: ProjectAutomationTriggerConfig | undefined;
  readonly tier: 1 | 2;
  readonly name: { readonly vi: string; readonly en: string };
  readonly description: { readonly vi: string; readonly en: string };
}

export interface StarterRuleBuildContext {
  projectId: string;
  locale: 'vi' | 'en';
  enabled?: boolean;
  columns?: readonly ProjectColumn[];
  labels?: readonly ProjectLabel[];
  ownerUserId?: string | null;
}

export interface ConditionDraftRow {
  id: string;
  field: ProjectAutomationConditionField | '';
  op: ProjectAutomationConditionOp;
  value: string;
  customFieldId: string;
}

export interface ActionDraftRow {
  id: string;
  type: BuilderActionType;
  status: ProjectAutomationTaskStatus;
  columnId: string;
  priority: ProjectTaskPriority;
  labelId: string;
  userId: string;
  notifyTarget: ProjectAutomationNotifyTarget;
  webhookUrl: string;
  commsMessageTemplate: string;
  subtaskTitlesRaw: string;
  subtaskTemplateId: string;
  taskTitle: string;
  grantId: string;
  feedbackId: string;
  customFieldId: string;
  customFieldTextValue: string;
}

export interface ActionDraftDefaults {
  columnId?: string;
  labelId?: string;
  userId?: string;
  customFieldId?: string;
}

const VY_ACTION_TYPE_SET = new Set<string>(
  PROJECT_AUTOMATION_VY_ACTION_TYPES.map((vt) => `vy_${vt}`),
);

/**
 * Classifies an automation action into Tier 1 (deterministic, auto-executed)
 * or Tier 2 (AI coworker @Vy proposal requiring human approval).
 */
export function actionTier(actionType: BuilderActionType): 1 | 2 {
  return VY_ACTION_TYPE_SET.has(actionType) ? 2 : 1;
}

export const PROJECT_AUTOMATION_STARTER_TEMPLATES: readonly ProjectAutomationStarterTemplate[] = [
  {
    id: 'pr_merged_done',
    category: 'software_git',
    triggerEvent: 'github.pr_merged',
    tier: 1,
    name: {
      vi: 'Tự động hoàn thành khi gộp PR / MR',
      en: 'Auto-complete task on PR / MR merge',
    },
    description: {
      vi: 'Chuyển trạng thái công việc sang Hoàn thành ngay khi PR / MR (GitHub, GitLab, Bitbucket) được gộp.',
      en: 'Move the linked task to Done as soon as its PR / MR (GitHub, GitLab, Bitbucket) is merged.',
    },
  },
  {
    id: 'subtasks_done_complete',
    category: 'team_milestones',
    triggerEvent: 'task.subtasks_all_done',
    tier: 1,
    name: {
      vi: 'Đóng việc cha & báo chủ dự án khi xong việc con',
      en: 'Complete parent & notify owner when subtasks finish',
    },
    description: {
      vi: 'Khi tất cả việc con hoàn thành, tự động đóng việc cha và gửi thông báo cho chủ dự án.',
      en: 'When all subtasks are done, mark the parent task done and notify the project owner.',
    },
  },
  {
    id: 'overdue_escalate',
    category: 'sla_alerts',
    triggerEvent: 'task.overdue',
    tier: 1,
    name: {
      vi: 'Cảnh báo công việc quá hạn',
      en: 'Escalate overdue tasks to owner',
    },
    description: {
      vi: 'Thông báo ngay cho chủ dự án khi công việc vượt quá ngày hạn đã cam kết.',
      en: 'Notify the project owner as soon as a task passes its committed due date.',
    },
  },
  {
    id: 'triage_vy_suggest',
    category: 'client_intake',
    triggerEvent: 'triage.received',
    tier: 2,
    name: {
      vi: 'Nhờ @Vy gợi ý phân loại yêu cầu mới',
      en: 'Ask @Vy to suggest triage for new intake',
    },
    description: {
      vi: 'Tự động gọi @Vy đề xuất loại việc, mức ưu tiên và nhãn vào hàng chờ duyệt 1 chạm.',
      en: 'Queue a @Vy triage proposal with suggested issue type, priority, and labels for 1-click approval.',
    },
  },
  {
    id: 'urgent_bug_alert',
    category: 'software_git',
    triggerEvent: 'task.created',
    tier: 1,
    name: {
      vi: 'Báo gấp lỗi nghiêm trọng mới tạo',
      en: 'Alert owner on urgent bug creation',
    },
    description: {
      vi: 'Khi tạo mới công việc thuộc loại Lỗi và mức ưu tiên Khẩn cấp, báo ngay cho chủ dự án.',
      en: 'When a new bug is created with urgent priority, immediately notify the project owner.',
    },
  },
  {
    id: 'cycle_release_notes',
    category: 'software_git',
    triggerEvent: 'cycle.completed',
    tier: 2,
    name: {
      vi: 'Nhờ @Vy soạn ghi chú phát hành cuối chu kỳ',
      en: 'Ask @Vy to draft cycle release notes',
    },
    description: {
      vi: 'Khi hoàn thành chu kỳ, nhờ @Vy tổng hợp ghi chú phát hành và đưa vào hàng chờ duyệt.',
      en: 'When a cycle completes, queue a @Vy release notes draft for human review.',
    },
  },
  {
    id: 'goal_at_risk_alert',
    category: 'sla_alerts',
    triggerEvent: 'goal.health_changed',
    tier: 1,
    name: {
      vi: 'Cảnh báo khi mục tiêu có nguy cơ hoặc chậm tiến độ',
      en: 'Alert owner when a goal is at risk or off track',
    },
    description: {
      vi: 'Thông báo ngay cho chủ dự án khi trạng thái mục tiêu liên kết chuyển sang Có nguy cơ hoặc Chậm tiến độ.',
      en: 'Notify the project owner as soon as a linked goal moves to At risk or Off track.',
    },
  },
  {
    id: 'cycle_started_kickoff',
    category: 'team_milestones',
    triggerEvent: 'cycle.started',
    tier: 1,
    name: {
      vi: 'Tạo việc khởi động khi bắt đầu chu kỳ mới',
      en: 'Create kickoff task when a cycle starts',
    },
    description: {
      vi: 'Khi bắt đầu chu kỳ làm việc mới, tự động tạo công việc rà soát phạm vi và báo cho chủ dự án.',
      en: 'When a new cycle starts, automatically create a kickoff review task and notify the project owner.',
    },
  },
  {
    id: 'milestone_completed_notify',
    category: 'team_milestones',
    triggerEvent: 'milestone.completed',
    tier: 1,
    name: {
      vi: 'Thông báo chủ dự án khi hoàn thành cột mốc',
      en: 'Notify owner when a milestone is completed',
    },
    description: {
      vi: 'Khi một cột mốc dự án chuyển sang Hoàn thành, gửi thông báo ngay cho chủ dự án để nghiệm thu.',
      en: 'When a project milestone is completed, notify the project owner immediately for sign-off.',
    },
  },
  {
    id: 'triage_sla_alert',
    category: 'client_intake',
    triggerEvent: 'triage.received',
    tier: 2,
    name: {
      vi: 'Tiếp nhận yêu cầu khách: báo chủ dự án & nhờ @Vy phân loại',
      en: 'Client intake SLA: notify owner & ask @Vy to triage',
    },
    description: {
      vi: 'Khi khách gửi yêu cầu mới, báo ngay cho chủ dự án và nhờ @Vy đề xuất phân loại vào hàng chờ duyệt.',
      en: 'When a new client request arrives in triage, notify the project owner and queue a @Vy triage proposal.',
    },
  },
  {
    id: 'overdue_2d_escalate',
    category: 'sla_alerts',
    triggerEvent: 'task.overdue',
    tier: 1,
    name: {
      vi: 'Leo thang việc quá hạn từ 2 ngày',
      en: 'Escalate tasks overdue by 2+ days',
    },
    description: {
      vi: 'Khi công việc quá hạn từ 2 ngày trở lên, tự động nâng mức ưu tiên lên Cao và báo cho chủ dự án.',
      en: 'When a task is overdue by 2 or more days, raise priority to High and alert the project owner.',
    },
  },
  {
    id: 'subtasks_done_in_review',
    category: 'team_milestones',
    triggerEvent: 'task.subtasks_all_done',
    tier: 1,
    name: {
      vi: 'Xong việc con -> chuyển Chờ duyệt & báo chủ dự án',
      en: 'All subtasks done -> move to In review & notify owner',
    },
    description: {
      vi: 'Khi tất cả việc con hoàn thành, chuyển việc cha sang Chờ duyệt và báo chủ dự án kiểm tra trước khi đóng.',
      en: 'When all subtasks finish, move the parent task to In review and notify the project owner for sign-off.',
    },
  },
  {
    id: 'milestone_done_acceptance_handoff',
    category: 'team_milestones',
    triggerEvent: 'milestone.completed',
    tier: 1,
    name: {
      vi: 'Hoàn thành cột mốc -> tạo việc nghiệm thu & ký eSign',
      en: 'Milestone done -> create acceptance & eSign handoff task',
    },
    description: {
      vi: 'Khi hoàn thành cột mốc, tự động tạo việc lập biên bản nghiệm thu gửi khách ký eSign và báo chủ dự án.',
      en: 'When a milestone is completed, create an acceptance and eSign handoff task and notify the project owner.',
    },
  },
  {
    id: 'urgent_unassigned_alert',
    category: 'sla_alerts',
    triggerEvent: 'task.created',
    tier: 1,
    name: {
      vi: 'Cảnh báo việc Khẩn cấp / Cao chưa có người nhận',
      en: 'Alert on unassigned Urgent or High priority tasks',
    },
    description: {
      vi: 'Khi có công việc mới mức Khẩn cấp hoặc Cao nhưng chưa giao cho ai, báo ngay cho chủ dự án để phân công.',
      en: 'When a new Urgent or High priority task has no assignee, notify the project owner immediately.',
    },
  },
  {
    id: 'due_soon_2d_high_priority_remind',
    category: 'sla_alerts',
    triggerEvent: 'task.due_soon',
    triggerConfig: { daysBefore: 2 },
    tier: 1,
    name: {
      vi: 'Nhắc trước hạn 2 ngày cho việc ưu tiên cao',
      en: 'Remind 2 days before due for high-priority tasks',
    },
    description: {
      vi: 'Khi công việc mức Cao hoặc Khẩn cấp còn mở sắp đến hạn trong 2 ngày tới, nhắc người phụ trách và chủ dự án.',
      en: 'When an open High or Urgent task is due within 2 days, notify the assignee and project owner.',
    },
  },
  {
    id: 'custom_field_changed_notify',
    category: 'team_milestones',
    triggerEvent: 'custom_field.changed',
    tier: 1,
    name: {
      vi: 'Báo chủ dự án khi trường tùy chỉnh thay đổi',
      en: 'Notify owner when a custom field changes',
    },
    description: {
      vi: 'Khi giá trị trường tùy chỉnh trên công việc thay đổi, gửi thông báo ngay cho chủ dự án để nắm tiến độ.',
      en: 'Whenever a task custom field changes value, notify the project owner automatically.',
    },
  },
  {
    id: 'budget_threshold_alert',
    category: 'sla_alerts',
    triggerEvent: 'budget.threshold_crossed',
    tier: 1,
    name: {
      vi: 'Cảnh báo vượt 80% ngân sách / biên lợi nhuận âm',
      en: 'Alert on 80% budget burn / negative margin',
    },
    description: {
      vi: 'Khi chi phí dự án vượt 80% hoặc 100% dự toán hoặc biên lợi nhuận chuyển âm, báo ngay cho chủ dự án và tạo việc rà soát ngân sách.',
      en: 'When project cost crosses 80% or 100% of budget or gross margin turns negative, notify the project owner and create a budget review task.',
    },
  },
] as const;

/**
 * Filters starter recipes by category (`all` returns all 17 recipes in catalog order).
 */
export function filterStarterTemplatesByCategory(
  category: AutomationRecipeCategoryFilter,
): readonly ProjectAutomationStarterTemplate[] {
  if (category === 'all') return PROJECT_AUTOMATION_STARTER_TEMPLATES;
  return PROJECT_AUTOMATION_STARTER_TEMPLATES.filter((tpl) => tpl.category === category);
}

function findUrgentLabelId(labels: readonly ProjectLabel[] | undefined): string | null {
  if (!labels || labels.length === 0) return null;
  const match = labels.find((label) => {
    const normalized = label.name.trim().toLowerCase();
    return normalized === 'urgent' || normalized === 'gấp' || normalized === 'khẩn cấp' || normalized === 'bug' || normalized === 'lỗi';
  });
  return match?.id ?? null;
}

/**
 * Builds a schema-valid ProjectAutomationRuleCreateInput for one of the 14 starter recipes,
 * auto-wiring the project's real labels or owner when available.
 */
export function buildStarterRuleInput(
  templateId: StarterTemplateId,
  context: StarterRuleBuildContext,
): ProjectAutomationRuleCreateInput {
  const template = PROJECT_AUTOMATION_STARTER_TEMPLATES.find((item) => item.id === templateId);
  if (!template) {
    throw new Error(`Unknown starter template: ${String(templateId)}`);
  }

  const locale = context.locale;
  const enabled = context.enabled ?? true;
  const base = {
    projectId: context.projectId,
    name: template.name[locale],
    description: template.description[locale],
    triggerEvent: template.triggerEvent,
    ...(template.triggerConfig ? { triggerConfig: template.triggerConfig } : {}),
    enabled,
    aiDrafted: false,
  };

  switch (templateId) {
    case 'pr_merged_done':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'set_status', status: 'done' }],
      };
    case 'subtasks_done_complete':
      return {
        ...base,
        conditions: [],
        actions: [
          { type: 'set_status', status: 'done' },
          { type: 'notify_member', target: 'project_owner' },
        ],
      };
    case 'overdue_escalate':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      };
    case 'triage_vy_suggest':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'vy_triage_suggest' }],
      };
    case 'urgent_bug_alert': {
      const urgentLabelId = findUrgentLabelId(context.labels);
      const actions: ProjectAutomationAction[] = [{ type: 'notify_member', target: 'project_owner' }];
      if (urgentLabelId) {
        actions.push({ type: 'add_label', labelId: urgentLabelId });
      }
      return {
        ...base,
        conditions: [
          { field: 'issue_type', op: 'eq', value: 'bug' },
          { field: 'priority', op: 'eq', value: 'urgent' },
        ],
        actions,
      };
    }
    case 'cycle_release_notes':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'vy_draft_release_notes' }],
      };
    case 'goal_at_risk_alert':
      return {
        ...base,
        conditions: [{ field: 'goal_health', op: 'in', value: ['at_risk', 'off_track'] }],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      };
    case 'cycle_started_kickoff':
      return {
        ...base,
        conditions: [],
        actions: [
          {
            type: 'create_task',
            title: locale === 'en' ? 'Cycle kickoff review & scope check' : 'Họp khởi động chu kỳ và rà soát phạm vi',
            priority: 'medium',
          },
          { type: 'notify_member', target: 'project_owner' },
        ],
      };
    case 'milestone_completed_notify':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      };
    case 'triage_sla_alert':
      return {
        ...base,
        conditions: [],
        actions: [
          { type: 'notify_member', target: 'project_owner' },
          {
            type: 'post_comms_message',
            messageTemplate:
              locale === 'en'
                ? 'New client intake in {{project.name}}: {{task.title}}.'
                : 'Yêu cầu tiếp nhận mới tại {{project.name}}: {{task.title}}.',
          },
          { type: 'vy_triage_suggest' },
        ],
      };
    case 'overdue_2d_escalate':
      return {
        ...base,
        conditions: [{ field: 'overdue_days', op: 'gte', value: 2 }],
        actions: [
          { type: 'set_priority', priority: 'high' },
          { type: 'notify_member', target: 'project_owner' },
          {
            type: 'post_comms_message',
            messageTemplate:
              locale === 'en'
                ? 'Overdue alert: {{task.title}} is overdue by {{overdue.days}} days in {{project.name}}.'
                : 'Cảnh báo quá hạn: {{task.title}} đã quá hạn {{overdue.days}} ngày tại {{project.name}}.',
          },
        ],
      };
    case 'subtasks_done_in_review':
      return {
        ...base,
        conditions: [],
        actions: [
          { type: 'set_status', status: 'in_review' },
          { type: 'notify_member', target: 'project_owner' },
        ],
      };
    case 'milestone_done_acceptance_handoff':
      return {
        ...base,
        conditions: [],
        actions: [
          {
            type: 'create_task',
            title:
              locale === 'en'
                ? 'Prepare acceptance minutes & send client eSign'
                : 'Lập biên bản nghiệm thu & gửi khách ký eSign',
            priority: 'high',
          },
          { type: 'notify_member', target: 'project_owner' },
        ],
      };
    case 'urgent_unassigned_alert':
      return {
        ...base,
        conditions: [
          { field: 'priority', op: 'in', value: ['urgent', 'high'] },
          { field: 'assignee_user_id', op: 'is_empty' },
        ],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      };
    case 'due_soon_2d_high_priority_remind':
      return {
        ...base,
        triggerConfig: { daysBefore: 2 },
        conditions: [{ field: 'priority', op: 'in', value: ['urgent', 'high'] }],
        actions: [
          { type: 'notify_member', target: 'assignee' },
          { type: 'notify_member', target: 'project_owner' },
        ],
      };
    case 'custom_field_changed_notify':
      return {
        ...base,
        conditions: [],
        actions: [{ type: 'notify_member', target: 'project_owner' }],
      };
    case 'budget_threshold_alert':
      return {
        ...base,
        conditions: [],
        actions: [
          { type: 'notify_member', target: 'project_owner' },
          {
            type: 'create_task',
            title:
              locale === 'en'
                ? 'Review project budget burn & margin'
                : 'Rà soát chi phí vượt ngưỡng & biên lợi nhuận dự án',
            priority: 'high',
          },
        ],
      };
  }
}

export interface AutomationRuleSentenceInput {
  triggerEvent: ProjectAutomationTriggerEvent;
  triggerConfig?: ProjectAutomationTriggerConfig | undefined;
  conditions?: readonly ProjectAutomationCondition[] | null | undefined;
  actions: readonly ProjectAutomationAction[];
}

export interface AutomationRuleSentenceLookup {
  columns?: ReadonlyArray<{ id: string; name: string }> | undefined;
  labels?: ReadonlyArray<{ id: string; name: string }> | undefined;
  members?: ReadonlyArray<{ userId: string; displayName?: string | null | undefined; email?: string | null | undefined }> | undefined;
  cycles?: ReadonlyArray<{ id: string; name: string }> | undefined;
  milestones?: ReadonlyArray<{ id: string; name: string }> | undefined;
  customFields?: ReadonlyArray<{ id: string; name: string }> | undefined;
}

export interface AutomationRuleSentenceParts {
  whenText: string;
  ifText: string | null;
  thenText: string;
  fullSentence: string;
}

const TRIGGER_SENTENCE_LABELS: Record<ProjectAutomationTriggerEvent, { readonly vi: string; readonly en: string }> = {
  'task.created': { vi: 'tạo công việc mới', en: 'a task is created' },
  'task.status_changed': { vi: 'đổi trạng thái hoặc cột bảng', en: 'task status or column changes' },
  'task.priority_changed': { vi: 'đổi mức ưu tiên', en: 'task priority changes' },
  'task.subtasks_all_done': { vi: 'tất cả việc con hoàn thành', en: 'all subtasks are completed' },
  'github.pr_merged': {
    vi: 'PR / MR đã gộp (GitHub, GitLab, Bitbucket)',
    en: 'PR / MR merged (GitHub, GitLab, Bitbucket)',
  },
  'triage.received': { vi: 'có yêu cầu mới trong hộp tiếp nhận', en: 'a new triage intake arrives' },
  'cycle.completed': { vi: 'hoàn thành chu kỳ', en: 'a cycle completes' },
  'task.overdue': { vi: 'công việc quá hạn', en: 'a task becomes overdue' },
  'task.due_soon': { vi: 'công việc sắp đến hạn', en: 'a task is due soon' },
  'custom_field.changed': { vi: 'trường tùy chỉnh thay đổi', en: 'a custom field changes' },
  'meeting.minutes_published': { vi: 'biên bản cuộc họp được công bố', en: 'meeting minutes are published' },
  'meeting.action_item_overdue': { vi: 'việc từ biên bản họp quá hạn', en: 'a meeting action item is overdue' },
  'goal.health_changed': { vi: 'sức khỏe mục tiêu thay đổi', en: 'goal health changes' },
  'cycle.started': { vi: 'bắt đầu chu kỳ mới', en: 'a new cycle starts' },
  'milestone.completed': { vi: 'hoàn thành cột mốc', en: 'a milestone is completed' },
  'budget.threshold_crossed': {
    vi: 'chi phí vượt ngưỡng ngân sách hoặc biên lợi nhuận âm',
    en: 'project budget threshold is crossed or margin turns negative',
  },
};

const TASK_STATUS_LABELS: Record<ProjectAutomationTaskStatus, { readonly vi: string; readonly en: string }> = {
  todo: { vi: 'Cần làm', en: 'To do' },
  in_progress: { vi: 'Đang làm', en: 'In progress' },
  waiting: { vi: 'Đang chờ', en: 'Waiting' },
  in_review: { vi: 'Chờ duyệt', en: 'In review' },
  done: { vi: 'Hoàn thành', en: 'Done' },
  cancelled: { vi: 'Đã hủy', en: 'Cancelled' },
};

const TASK_PRIORITY_LABELS: Record<ProjectTaskPriority, { readonly vi: string; readonly en: string }> = {
  urgent: { vi: 'Khẩn cấp', en: 'Urgent' },
  high: { vi: 'Cao', en: 'High' },
  medium: { vi: 'Trung bình', en: 'Medium' },
  low: { vi: 'Thấp', en: 'Low' },
  none: { vi: 'Không đặt', en: 'None' },
};

const TASK_ISSUE_TYPE_LABELS: Record<ProjectTaskIssueType, { readonly vi: string; readonly en: string }> = {
  task: { vi: 'Công việc', en: 'Task' },
  bug: { vi: 'Lỗi', en: 'Bug' },
  feature: { vi: 'Tính năng', en: 'Feature' },
  improvement: { vi: 'Cải tiến', en: 'Improvement' },
};

const GOAL_HEALTH_LABELS: Record<ProjectAutomationGoalHealthValue, { readonly vi: string; readonly en: string }> = {
  on_track: { vi: 'Đúng tiến độ', en: 'On track' },
  at_risk: { vi: 'Có nguy cơ', en: 'At risk' },
  off_track: { vi: 'Chậm tiến độ', en: 'Off track' },
};

const CONDITION_FIELD_LABELS: Record<ProjectAutomationConditionField, { readonly vi: string; readonly en: string }> = {
  status: { vi: 'Trạng thái', en: 'Status' },
  priority: { vi: 'Mức ưu tiên', en: 'Priority' },
  column_id: { vi: 'Cột bảng', en: 'Board column' },
  assignee_user_id: { vi: 'Người thực hiện', en: 'Assignee' },
  label_id: { vi: 'Nhãn', en: 'Label' },
  cycle_id: { vi: 'Chu kỳ', en: 'Cycle' },
  milestone_id: { vi: 'Cột mốc', en: 'Milestone' },
  issue_type: { vi: 'Loại việc', en: 'Issue type' },
  overdue_days: { vi: 'Số ngày quá hạn', en: 'Overdue days' },
  goal_health: { vi: 'Sức khỏe mục tiêu', en: 'Goal health' },
  custom_field: { vi: 'Trường tùy chỉnh', en: 'Custom field' },
};

function joinReadable(items: readonly string[], locale: 'vi' | 'en'): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) {
    return locale === 'en' ? `${items[0]} and ${items[1]}` : `${items[0]} và ${items[1]}`;
  }
  const head = items.slice(0, -1).join(', ');
  const tail = items[items.length - 1]!;
  return locale === 'en' ? `${head}, and ${tail}` : `${head} và ${tail}`;
}

function lookupColumnName(id: string, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  const found = lookup.columns?.find((c) => c.id === id)?.name.trim();
  if (found) return found;
  return locale === 'en' ? 'deleted column' : 'cột đã xóa';
}

function lookupLabelName(id: string, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  const found = lookup.labels?.find((l) => l.id === id)?.name.trim();
  if (found) return found;
  return locale === 'en' ? 'deleted label' : 'nhãn đã xóa';
}

function lookupMemberName(userId: string, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  const member = lookup.members?.find((m) => m.userId === userId);
  const label = member?.displayName?.trim() || member?.email?.trim();
  if (label) return label;
  return locale === 'en' ? 'removed member' : 'thành viên đã xóa';
}

function lookupCycleName(id: string, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  const found = lookup.cycles?.find((c) => c.id === id)?.name.trim();
  if (found) return found;
  return locale === 'en' ? 'deleted cycle' : 'chu kỳ đã xóa';
}

function lookupMilestoneName(id: string, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  const found = lookup.milestones?.find((m) => m.id === id)?.name.trim();
  if (found) return found;
  return locale === 'en' ? 'deleted milestone' : 'cột mốc đã xóa';
}

function lookupCustomFieldName(id: string | undefined, lookup: AutomationRuleSentenceLookup, locale: 'vi' | 'en'): string {
  if (!id) return CONDITION_FIELD_LABELS.custom_field[locale];
  const found = lookup.customFields?.find((cf) => cf.id === id)?.name.trim();
  if (found) return found;
  return locale === 'en' ? 'deleted custom field' : 'trường đã xóa';
}

function formatStatusLabel(raw: string, locale: 'vi' | 'en'): string {
  const known = TASK_STATUS_LABELS[raw as ProjectAutomationTaskStatus];
  return known ? known[locale] : raw;
}

function formatPriorityLabel(raw: string, locale: 'vi' | 'en'): string {
  const known = TASK_PRIORITY_LABELS[raw as ProjectTaskPriority];
  return known ? known[locale] : raw;
}

function formatIssueTypeLabel(raw: string, locale: 'vi' | 'en'): string {
  const known = TASK_ISSUE_TYPE_LABELS[raw as ProjectTaskIssueType];
  return known ? known[locale] : raw;
}

function formatGoalHealthLabel(raw: string, locale: 'vi' | 'en'): string {
  const known = GOAL_HEALTH_LABELS[raw as ProjectAutomationGoalHealthValue];
  return known ? known[locale] : raw;
}

function formatSingleConditionValue(
  field: ProjectAutomationConditionField,
  raw: string | number | boolean,
  lookup: AutomationRuleSentenceLookup,
  locale: 'vi' | 'en',
): string {
  if (typeof raw === 'boolean') {
    if (locale === 'en') return raw ? 'Yes' : 'No';
    return raw ? 'Có' : 'Không';
  }
  const str = String(raw);
  switch (field) {
    case 'status':
      return formatStatusLabel(str, locale);
    case 'priority':
      return formatPriorityLabel(str, locale);
    case 'issue_type':
      return formatIssueTypeLabel(str, locale);
    case 'goal_health':
      return formatGoalHealthLabel(str, locale);
    case 'column_id':
      return `"${lookupColumnName(str, lookup, locale)}"`;
    case 'label_id':
      return `"${lookupLabelName(str, lookup, locale)}"`;
    case 'assignee_user_id':
      return lookupMemberName(str, lookup, locale);
    case 'cycle_id':
      return `"${lookupCycleName(str, lookup, locale)}"`;
    case 'milestone_id':
      return `"${lookupMilestoneName(str, lookup, locale)}"`;
    case 'overdue_days': {
      const n = Number(raw);
      if (locale === 'en') {
        return `${str} ${n === 1 ? 'day' : 'days'}`;
      }
      return `${str} ngày`;
    }
    case 'custom_field':
      return `"${str}"`;
  }
}

function formatConditionClause(
  condition: ProjectAutomationCondition,
  lookup: AutomationRuleSentenceLookup,
  locale: 'vi' | 'en',
): string {
  const fieldLabel =
    condition.field === 'custom_field'
      ? lookupCustomFieldName(condition.customFieldId, lookup, locale)
      : CONDITION_FIELD_LABELS[condition.field][locale];

  if (condition.op === 'is_empty') {
    return locale === 'en' ? `${fieldLabel} is empty` : `${fieldLabel} đang trống`;
  }
  if (condition.op === 'is_set') {
    return locale === 'en' ? `${fieldLabel} is set` : `${fieldLabel} đã có giá trị`;
  }

  const rawVal = condition.value;
  if (Array.isArray(rawVal)) {
    const formattedList =
      rawVal.length > 0
        ? rawVal.map((item) => formatSingleConditionValue(condition.field, item, lookup, locale)).join(', ')
        : locale === 'en'
          ? 'empty list'
          : 'danh sách trống';
    if (condition.op === 'not_in') {
      return locale === 'en'
        ? `${fieldLabel} is not in ${formattedList}`
        : `${fieldLabel} không thuộc ${formattedList}`;
    }
    return locale === 'en'
      ? `${fieldLabel} is in ${formattedList}`
      : `${fieldLabel} thuộc ${formattedList}`;
  }

  const formattedVal =
    rawVal === undefined || rawVal === null || rawVal === ''
      ? locale === 'en'
        ? 'any value'
        : 'bất kỳ'
      : formatSingleConditionValue(condition.field, rawVal, lookup, locale);

  switch (condition.op) {
    case 'eq':
      return locale === 'en' ? `${fieldLabel} is ${formattedVal}` : `${fieldLabel} là ${formattedVal}`;
    case 'neq':
      return locale === 'en' ? `${fieldLabel} is not ${formattedVal}` : `${fieldLabel} khác ${formattedVal}`;
    case 'gte':
      return `${fieldLabel} >= ${formattedVal}`;
    case 'lte':
      return `${fieldLabel} <= ${formattedVal}`;
    case 'in':
      return locale === 'en' ? `${fieldLabel} is in ${formattedVal}` : `${fieldLabel} thuộc ${formattedVal}`;
    case 'not_in':
      return locale === 'en' ? `${fieldLabel} is not in ${formattedVal}` : `${fieldLabel} không thuộc ${formattedVal}`;
  }
}

function safeWebhookHost(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname || 'HTTPS';
  } catch {
    return 'HTTPS';
  }
}

function formatActionClause(
  action: ProjectAutomationAction,
  lookup: AutomationRuleSentenceLookup,
  locale: 'vi' | 'en',
): string {
  switch (action.type) {
    case 'set_status': {
      const st = formatStatusLabel(action.status, locale);
      return locale === 'en' ? `set status to ${st}` : `đổi trạng thái sang ${st}`;
    }
    case 'set_column': {
      const col = lookupColumnName(action.columnId, lookup, locale);
      return locale === 'en' ? `move to column "${col}"` : `chuyển sang cột "${col}"`;
    }
    case 'set_priority': {
      const prio = formatPriorityLabel(action.priority, locale);
      return locale === 'en' ? `set priority to ${prio}` : `đổi mức ưu tiên thành ${prio}`;
    }
    case 'assign_member': {
      if (!action.userId) {
        return locale === 'en' ? 'unassign task' : 'gỡ người thực hiện';
      }
      const member = lookupMemberName(action.userId, lookup, locale);
      return locale === 'en' ? `assign to ${member}` : `giao cho ${member}`;
    }
    case 'add_label': {
      const lbl = lookupLabelName(action.labelId, lookup, locale);
      return locale === 'en' ? `add label "${lbl}"` : `gắn nhãn "${lbl}"`;
    }
    case 'remove_label': {
      const lbl = lookupLabelName(action.labelId, lookup, locale);
      return locale === 'en' ? `remove label "${lbl}"` : `gỡ nhãn "${lbl}"`;
    }
    case 'set_custom_field': {
      const fieldName = lookupCustomFieldName(action.fieldId, lookup, locale);
      const numericText =
        action.numericValue !== undefined && action.numericValue !== null && action.numericValue.trim() !== ''
          ? action.currencyCode
            ? `${action.numericValue.trim()} ${action.currencyCode}`
            : action.numericValue.trim()
          : '';
      const val =
        action.textValue?.trim() ||
        numericText ||
        action.dateValue ||
        (typeof action.boolValue === 'boolean'
          ? locale === 'en'
            ? action.boolValue
              ? 'Yes'
              : 'No'
            : action.boolValue
              ? 'Có'
              : 'Không'
          : '') ||
        (action.optionKeys && action.optionKeys.length > 0 ? action.optionKeys.join(', ') : '');
      if (val) {
        return locale === 'en'
          ? `set field "${fieldName}" to "${val}"`
          : `cập nhật trường "${fieldName}" = "${val}"`;
      }
      return locale === 'en' ? `clear field "${fieldName}"` : `xóa giá trị trường "${fieldName}"`;
    }
    case 'create_subtasks_from_template': {
      const count = action.titles?.length ?? 0;
      if (count > 0) {
        return locale === 'en'
          ? `create ${String(count)} ${count === 1 ? 'subtask' : 'subtasks'}`
          : `tạo ${String(count)} việc con`;
      }
      return locale === 'en' ? 'create subtasks from template' : 'tạo việc con từ mẫu';
    }
    case 'move_to_next_cycle':
      return locale === 'en' ? 'move to next cycle' : 'chuyển sang chu kỳ kế tiếp';
    case 'create_task': {
      const title = action.title.trim();
      const extras: string[] = [];
      if (action.priority && action.priority !== 'none') {
        const prio = formatPriorityLabel(action.priority, locale);
        extras.push(locale === 'en' ? `priority ${prio}` : `ưu tiên ${prio}`);
      }
      if (action.columnId) {
        const col = lookupColumnName(action.columnId, lookup, locale);
        extras.push(locale === 'en' ? `column "${col}"` : `cột "${col}"`);
      }
      if (action.assignUserId) {
        const assignee = lookupMemberName(action.assignUserId, lookup, locale);
        extras.push(locale === 'en' ? `assigned to ${assignee}` : `giao ${assignee}`);
      }
      const suffix = extras.length > 0 ? ` (${extras.join(', ')})` : '';
      return locale === 'en' ? `create task "${title}"${suffix}` : `tạo việc "${title}"${suffix}`;
    }
    case 'notify_member': {
      switch (action.target) {
        case 'project_owner':
          return locale === 'en' ? 'notify project owner' : 'báo chủ dự án';
        case 'assignee':
          return locale === 'en' ? 'notify assignee' : 'báo người được giao việc';
        case 'creator':
          return locale === 'en' ? 'notify task creator' : 'báo người tạo việc';
        case 'specific_member': {
          const member = action.userId
            ? lookupMemberName(action.userId, lookup, locale)
            : locale === 'en'
              ? 'specific member'
              : 'thành viên cụ thể';
          return locale === 'en' ? `notify ${member}` : `báo ${member}`;
        }
      }
    }
    case 'emit_webhook': {
      const host = safeWebhookHost(action.url);
      return locale === 'en' ? `send webhook to ${host}` : `gửi webhook tới ${host}`;
    }
    case 'post_comms_message':
      return locale === 'en' ? 'post to Project Comms' : 'đăng tin vào Thảo luận dự án';
    case 'wake_mcp_agent':
      return locale === 'en' ? 'wake connected MCP agent' : 'đánh thức đồng nghiệp AI kết nối ngoài';
    case 'vy_triage_suggest':
      return locale === 'en' ? 'ask @Vy to suggest triage (needs approval)' : 'nhờ @Vy gợi ý phân loại (chờ duyệt)';
    case 'vy_summarize_thread':
      return locale === 'en' ? 'ask @Vy to summarize thread (needs approval)' : 'nhờ @Vy tóm tắt trao đổi (chờ duyệt)';
    case 'vy_draft_subtasks':
      return locale === 'en' ? 'ask @Vy to draft subtasks (needs approval)' : 'nhờ @Vy soạn việc con (chờ duyệt)';
    case 'vy_draft_release_notes':
      return locale === 'en'
        ? 'ask @Vy to draft release notes (needs approval)'
        : 'nhờ @Vy soạn ghi chú phát hành (chờ duyệt)';
    case 'vy_draft_portal_reply':
      return locale === 'en'
        ? 'ask @Vy to draft portal reply (needs approval)'
        : 'nhờ @Vy soạn phản hồi cổng KH (chờ duyệt)';
  }
}

/**
 * Converts any automation rule's trigger, conditions, and actions into crisp, plain Vietnamese or English
 * KHI ... · NẾU ... · THÌ ... (WHEN ... · IF ... · THEN ...) structured parts with safe entity fallbacks.
 */
export function formatAutomationRuleSentence(
  rule: AutomationRuleSentenceInput,
  lookup: AutomationRuleSentenceLookup = {},
  locale: 'vi' | 'en' = 'vi',
): AutomationRuleSentenceParts {
  const triggerEntry = TRIGGER_SENTENCE_LABELS[rule.triggerEvent];
  let whenText = triggerEntry ? triggerEntry[locale] : String(rule.triggerEvent);
  if (rule.triggerEvent === 'task.due_soon' && rule.triggerConfig?.daysBefore !== undefined) {
    const days = rule.triggerConfig.daysBefore;
    whenText =
      locale === 'en'
        ? `a task is due soon (within ${String(days)} ${days === 1 ? 'day' : 'days'})`
        : `công việc sắp đến hạn (trước hạn ${String(days)} ngày)`;
  } else if (rule.triggerEvent === 'custom_field.changed' && rule.triggerConfig?.fieldId) {
    const fieldName = lookupCustomFieldName(rule.triggerConfig.fieldId, lookup, locale);
    whenText =
      locale === 'en' ? `field "${fieldName}" changes` : `trường "${fieldName}" thay đổi`;
  }

  const conditions = rule.conditions ?? [];
  const ifText =
    conditions.length > 0
      ? joinReadable(
          conditions.map((cond) => formatConditionClause(cond, lookup, locale)),
          locale,
        )
      : null;

  const thenText =
    rule.actions.length > 0
      ? joinReadable(
          rule.actions.map((act) => formatActionClause(act, lookup, locale)),
          locale,
        )
      : locale === 'en'
        ? 'no actions configured yet'
        : 'chưa chọn hành động';

  const whenPrefix = locale === 'en' ? 'WHEN' : 'KHI';
  const ifPrefix = locale === 'en' ? 'IF' : 'NẾU';
  const thenPrefix = locale === 'en' ? 'THEN' : 'THÌ';

  const fullSentence = ifText
    ? `${whenPrefix} ${whenText} · ${ifPrefix} ${ifText} · ${thenPrefix} ${thenText}`
    : `${whenPrefix} ${whenText} · ${thenPrefix} ${thenText}`;

  return { whenText, ifText, thenText, fullSentence };
}

export function createEmptyConditionDraftRow(id: string, customFieldId = ''): ConditionDraftRow {
  return {
    id,
    field: '',
    op: 'eq',
    value: '',
    customFieldId,
  };
}

export function conditionToDraftRow(condition: ProjectAutomationCondition, id: string): ConditionDraftRow {
  let value = '';
  if (Array.isArray(condition.value)) {
    value = condition.value.join(', ');
  } else if (condition.value !== undefined && condition.value !== null) {
    value = String(condition.value);
  }
  return {
    id,
    field: condition.field,
    op: condition.op,
    value,
    customFieldId: condition.customFieldId ?? '',
  };
}

const ALL_CONDITION_OPS: readonly ProjectAutomationConditionOp[] = [
  'eq',
  'neq',
  'in',
  'not_in',
  'gte',
  'lte',
  'is_set',
  'is_empty',
];

export const OVERDUE_DAYS_CONDITION_OPS: readonly ProjectAutomationConditionOp[] = [
  'gte',
  'lte',
  'eq',
  'neq',
  'is_set',
  'is_empty',
];

export const GOAL_HEALTH_CONDITION_OPS: readonly ProjectAutomationConditionOp[] = [
  'eq',
  'neq',
  'in',
  'not_in',
  'is_set',
  'is_empty',
];

export function conditionOpsForField(
  field: ProjectAutomationConditionField | '',
): readonly ProjectAutomationConditionOp[] {
  if (field === 'overdue_days') return OVERDUE_DAYS_CONDITION_OPS;
  if (field === 'goal_health') return GOAL_HEALTH_CONDITION_OPS;
  return ALL_CONDITION_OPS;
}

export function draftRowToCondition(row: ConditionDraftRow): ProjectAutomationCondition | null {
  if (!row.field) return null;
  const needsNoValue = row.op === 'is_set' || row.op === 'is_empty';
  let parsedVal: ProjectAutomationCondition['value'];
  if (row.field === 'overdue_days') {
    if (needsNoValue) {
      parsedVal = undefined;
    } else if (row.op === 'in' || row.op === 'not_in') {
      return null;
    } else {
      const trimmed = row.value.trim();
      if (!trimmed) return null;
      const parsedNum = Number(trimmed);
      if (!Number.isFinite(parsedNum) || parsedNum < 0) return null;
      parsedVal = parsedNum;
    }
  } else if (needsNoValue) {
    parsedVal = undefined;
  } else if (row.op === 'in' || row.op === 'not_in') {
    parsedVal = row.value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  } else {
    parsedVal = row.value.trim();
  }

  if (row.field === 'custom_field') {
    if (!row.customFieldId) return null;
    return {
      field: 'custom_field',
      op: row.op,
      customFieldId: row.customFieldId,
      ...(parsedVal !== undefined ? { value: parsedVal } : {}),
    };
  }

  return {
    field: row.field,
    op: row.op,
    ...(parsedVal !== undefined ? { value: parsedVal } : {}),
  };
}

export function createDefaultActionDraftRow(id: string, defaults: ActionDraftDefaults = {}): ActionDraftRow {
  return {
    id,
    type: 'set_priority',
    status: 'in_progress',
    columnId: defaults.columnId ?? '',
    priority: 'high',
    labelId: defaults.labelId ?? '',
    userId: defaults.userId ?? '',
    notifyTarget: 'project_owner',
    webhookUrl: '',
    commsMessageTemplate: '',
    subtaskTitlesRaw: '',
    subtaskTemplateId: '',
    taskTitle: '',
    grantId: '',
    feedbackId: '',
    customFieldId: defaults.customFieldId ?? '',
    customFieldTextValue: '',
  };
}

// A rule that starts from a meeting runs only these actions (#7090). wake_mcp_agent is allowed by the contract but skipped at run time for a meeting event, so the builder does not offer it.
export const MEETING_ACTION_TYPE_OPTIONS: readonly BuilderActionType[] = [
  'create_task',
  'notify_member',
  'emit_webhook',
  'post_comms_message',
];

// Project-level triggers (goal.health_changed, cycle.started, milestone.completed) have no source task, so only project-level deterministic actions are offered in the builder (#7479).
export const PROJECT_LEVEL_ACTION_TYPE_OPTIONS: readonly BuilderActionType[] = [
  'notify_member',
  'create_task',
  'emit_webhook',
  'post_comms_message',
];

// The first action row a rule of this trigger starts with: a meeting rule starts with a task (no priority until a person picks one), a project-level rule starts with notify_member, every other rule with the usual default.
export function createDefaultActionDraftRowFor(
  trigger: string,
  id: string,
  defaults: ActionDraftDefaults = {},
): ActionDraftRow {
  const base = createDefaultActionDraftRow(id, defaults);
  // No assignee: a task made by a rule is assigned only when a person picks someone, and the person must hold a position (the engine refuses one without).
  if (isProjectAutomationMeetingTrigger(trigger)) {
    return { ...base, type: 'create_task', priority: 'none', userId: '' };
  }
  if (isProjectAutomationProjectLevelTrigger(trigger)) {
    return { ...base, type: 'notify_member', notifyTarget: 'project_owner', priority: 'none', userId: '' };
  }
  return base;
}

// What changes on a row when its action type changes. A create_task row starts with no priority and no assignee, so a member that another type defaulted to is never kept silently; a type that
// needs a member takes the default one when the row has none.
export function actionRowPatchForType(row: ActionDraftRow, nextType: BuilderActionType, defaults: ActionDraftDefaults = {}): Partial<ActionDraftRow> {
  if (nextType === 'create_task') return { type: nextType, priority: 'none', userId: '' };
  return { type: nextType, userId: row.userId || (defaults.userId ?? '') };
}

export interface TaskAssigneeOption {
  userId: string;
  label: string;
  // A member who holds no position cannot be assigned by a rule (the engine refuses it): shown, but not selectable.
  disabled: boolean;
}

// The members a create_task row may offer as its assignee. `hasPosition` unknown (undefined) counts as selectable; only a known false disables.
export function taskAssigneeOptions(members: ReadonlyArray<{ userId: string; displayName?: string | null; email?: string | null; hasPosition?: boolean }>): TaskAssigneeOption[] {
  return members.map((m) => ({ userId: m.userId, label: m.displayName ?? m.email ?? m.userId, disabled: m.hasPosition === false }));
}

// Switching a rule's trigger keeps the rows the new trigger can run: a meeting trigger keeps only its own action types, while non-meeting triggers keep every action type (including create_task). Never returns an empty list.
export function actionRowsForTrigger(
  trigger: string,
  rows: readonly ActionDraftRow[],
  makeDefault: () => ActionDraftRow,
): ActionDraftRow[] {
  const meeting = isProjectAutomationMeetingTrigger(trigger);
  const projectLevel = isProjectAutomationProjectLevelTrigger(trigger);
  const disallowWake = trigger === 'task.due_soon' || trigger === 'custom_field.changed';
  const kept = meeting
    ? rows.filter((row) => MEETING_ACTION_TYPE_OPTIONS.includes(row.type))
    : projectLevel
      ? rows.filter((row) => PROJECT_LEVEL_ACTION_TYPE_OPTIONS.includes(row.type))
      : disallowWake
        ? rows.filter((row) => row.type !== 'wake_mcp_agent')
        : [...rows];
  return kept.length > 0 ? kept : [makeDefault()];
}

export function actionToDraftRow(
  action: ProjectAutomationAction,
  id: string,
  defaults: ActionDraftDefaults = {},
): ActionDraftRow {
  const base = createDefaultActionDraftRow(id, defaults);
  switch (action.type) {
    case 'set_status':
      return { ...base, type: 'set_status', status: action.status };
    case 'set_column':
      return { ...base, type: 'set_column', columnId: action.columnId };
    case 'set_priority':
      return { ...base, type: 'set_priority', priority: action.priority };
    case 'assign_member':
      return { ...base, type: 'assign_member', userId: action.userId ?? '' };
    case 'add_label':
      return { ...base, type: 'add_label', labelId: action.labelId };
    case 'remove_label':
      return { ...base, type: 'remove_label', labelId: action.labelId };
    case 'set_custom_field':
      return {
        ...base,
        type: 'set_custom_field',
        customFieldId: action.fieldId,
        customFieldTextValue: action.textValue ?? '',
      };
    case 'create_subtasks_from_template':
      return {
        ...base,
        type: 'create_subtasks_from_template',
        subtaskTemplateId: action.templateId ?? '',
        subtaskTitlesRaw: (action.titles ?? []).join('\n'),
      };
    case 'move_to_next_cycle':
      return { ...base, type: 'move_to_next_cycle' };
    case 'create_task':
      return {
        ...base,
        type: 'create_task',
        taskTitle: action.title,
        // A rule saved without a priority makes a task with none (the engine's default), not the row default.
        priority: action.priority ?? 'none',
        columnId: action.columnId ?? '',
        userId: action.assignUserId ?? '',
      };
    case 'notify_member':
      return {
        ...base,
        type: 'notify_member',
        notifyTarget: action.target,
        userId: action.userId ?? base.userId,
      };
    case 'emit_webhook':
      return { ...base, type: 'emit_webhook', webhookUrl: action.url };
    case 'post_comms_message':
      return { ...base, type: 'post_comms_message', commsMessageTemplate: action.messageTemplate };
    case 'wake_mcp_agent':
      return { ...base, type: 'wake_mcp_agent', grantId: action.grantId ?? '' };
    case 'vy_triage_suggest':
    case 'vy_summarize_thread':
    case 'vy_draft_subtasks':
    case 'vy_draft_release_notes':
      return { ...base, type: action.type };
    case 'vy_draft_portal_reply':
      return { ...base, type: 'vy_draft_portal_reply', feedbackId: action.feedbackId ?? '' };
  }
}

export function draftRowToAction(row: ActionDraftRow): ProjectAutomationAction | null {
  switch (row.type) {
    case 'set_priority':
      return { type: 'set_priority', priority: row.priority };
    case 'set_status':
      return { type: 'set_status', status: row.status };
    case 'set_column':
      return row.columnId ? { type: 'set_column', columnId: row.columnId } : null;
    case 'assign_member':
      return { type: 'assign_member', userId: row.userId || null };
    case 'add_label':
      return row.labelId ? { type: 'add_label', labelId: row.labelId } : null;
    case 'remove_label':
      return row.labelId ? { type: 'remove_label', labelId: row.labelId } : null;
    case 'set_custom_field':
      return row.customFieldId
        ? {
            type: 'set_custom_field',
            fieldId: row.customFieldId,
            textValue: row.customFieldTextValue.trim() || null,
          }
        : null;
    case 'move_to_next_cycle':
      return { type: 'move_to_next_cycle' };
    case 'create_task': {
      const title = row.taskTitle.trim();
      if (!title) return null;
      return {
        type: 'create_task',
        title,
        priority: row.priority,
        ...(row.columnId ? { columnId: row.columnId } : {}),
        ...(row.userId ? { assignUserId: row.userId } : {}),
      };
    }
    case 'notify_member':
      return {
        type: 'notify_member',
        target: row.notifyTarget,
        ...(row.notifyTarget === 'specific_member' && row.userId ? { userId: row.userId } : {}),
      };
    case 'emit_webhook': {
      const clean = normalizeSafeHttpsAutomationUrl(row.webhookUrl);
      if (!clean) return null;
      return { type: 'emit_webhook', url: clean };
    }
    case 'post_comms_message': {
      const msg = row.commsMessageTemplate.trim();
      if (!msg) return null;
      return { type: 'post_comms_message', messageTemplate: msg.slice(0, PROJECT_AUTOMATION_COMMS_MESSAGE_MAX) };
    }
    case 'wake_mcp_agent':
      return { type: 'wake_mcp_agent', grantId: row.grantId || null };
    case 'create_subtasks_from_template': {
      const titles = row.subtaskTitlesRaw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, PROJECT_AUTOMATION_SUBTASKS_MAX);
      if (titles.length === 0 && !row.subtaskTemplateId) return null;
      return {
        type: 'create_subtasks_from_template',
        ...(row.subtaskTemplateId ? { templateId: row.subtaskTemplateId } : {}),
        ...(titles.length > 0 ? { titles } : {}),
      };
    }
    case 'vy_triage_suggest':
    case 'vy_summarize_thread':
    case 'vy_draft_subtasks':
    case 'vy_draft_release_notes':
      return { type: row.type };
    case 'vy_draft_portal_reply':
      return {
        type: 'vy_draft_portal_reply',
        ...(row.feedbackId ? { feedbackId: row.feedbackId } : {}),
      };
  }
}
