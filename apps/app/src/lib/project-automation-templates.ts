// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15A Slice 1 (Refs #7007): 6 curated SME & software automation starter templates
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
  type ProjectAutomationNotifyTarget,
  type ProjectAutomationRuleCreateInput,
  type ProjectAutomationTaskStatus,
  type ProjectAutomationTriggerEvent,
  type ProjectColumn,
  type ProjectLabel,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';

export type BuilderActionType = ProjectAutomationAction['type'];

export type StarterTemplateId =
  | 'pr_merged_done'
  | 'subtasks_done_complete'
  | 'overdue_escalate'
  | 'triage_vy_suggest'
  | 'urgent_bug_alert'
  | 'cycle_release_notes'
  | 'goal_at_risk_alert'
  | 'cycle_started_kickoff'
  | 'milestone_completed_notify';

export interface ProjectAutomationStarterTemplate {
  readonly id: StarterTemplateId;
  readonly triggerEvent: ProjectAutomationTriggerEvent;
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
] as const;

function findUrgentLabelId(labels: readonly ProjectLabel[] | undefined): string | null {
  if (!labels || labels.length === 0) return null;
  const match = labels.find((label) => {
    const normalized = label.name.trim().toLowerCase();
    return normalized === 'urgent' || normalized === 'gấp' || normalized === 'khẩn cấp' || normalized === 'bug' || normalized === 'lỗi';
  });
  return match?.id ?? null;
}

/**
 * Builds a schema-valid ProjectAutomationRuleCreateInput for one of the 6 starter templates,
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
  }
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
export const MEETING_ACTION_TYPE_OPTIONS: readonly BuilderActionType[] = ['create_task', 'notify_member', 'emit_webhook'];

// Project-level triggers (goal.health_changed, cycle.started, milestone.completed) have no source task, so only project-level deterministic actions are offered in the builder (#7479).
export const PROJECT_LEVEL_ACTION_TYPE_OPTIONS: readonly BuilderActionType[] = [
  'notify_member',
  'create_task',
  'emit_webhook',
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
  const kept = meeting
    ? rows.filter((row) => MEETING_ACTION_TYPE_OPTIONS.includes(row.type))
    : projectLevel
      ? rows.filter((row) => PROJECT_LEVEL_ACTION_TYPE_OPTIONS.includes(row.type))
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
