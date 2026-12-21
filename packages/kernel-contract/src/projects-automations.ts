// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3): Projects 2-Tier AI-Friendly Automation contracts.
import { z } from 'zod';
import { BOARD_TASK_STATUSES, zProjectColumnStatus, zProjectTaskIssueType, zProjectTaskPriority } from './projects.ts';
import { zId, zLocalDate, zTaskStatus } from './schemas.ts';

export const PROJECT_AUTOMATION_RULES_ENABLED_MAX = 25;
export const PROJECT_AUTOMATION_RULE_NAME_MAX = 120;
export const PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX = 500;
export const PROJECT_AUTOMATION_CONDITIONS_MAX = 10;
export const PROJECT_AUTOMATION_CONDITIONS_MAX_BYTES = 4096;
export const PROJECT_AUTOMATION_ACTIONS_MAX = 5;
export const PROJECT_AUTOMATION_ACTIONS_MAX_BYTES = 4096;
export const PROJECT_AUTOMATION_RECURSION_DEPTH_MAX = 2;
export const PROJECT_AUTOMATION_SUBTASKS_MAX = 10;
export const PROJECT_AUTOMATION_OVERDUE_SWEEP_BATCH = 200;
export const PROJECT_AUTOMATION_SIMULATE_TASKS_MAX = 50;
export const PROJECT_AUTOMATION_RUNS_LIST_DEFAULT = 50;
export const PROJECT_AUTOMATION_RUNS_LIST_MAX = 200;
export const PROJECT_AUTOMATION_PROPOSALS_LIST_DEFAULT = 50;
export const PROJECT_AUTOMATION_PROPOSALS_LIST_MAX = 200;
export const PROJECT_AUTOMATION_PROMPT_MAX = 1000;
export const PROJECT_AUTOMATION_REASON_MAX = 1000;
export const PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX = 200;
export const PROJECT_AUTOMATION_DECISION_NOTE_MAX = 500;
export const PROJECT_AUTOMATION_PORTAL_REPLY_MAX = 2000;
export const PROJECT_AUTOMATION_RELEASE_NOTES_MAX = 4000;
export const PROJECT_AUTOMATION_THREAD_SUMMARY_MAX = 1500;
export const PROJECT_AUTOMATION_WEBHOOK_URL_MAX = 500;
export const PROJECT_AUTOMATION_COMMS_MESSAGE_MAX = 500;
export const PROJECT_AUTOMATION_COMMS_THREAD_TITLE = 'Cảnh báo tự động hóa';
export const PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_DEFAULT = 4;
export const PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_MAX = 168;
export const PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX = 5;
export const PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT = 2;
export const PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN = 1;
export const PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX = 7;
export const PROJECT_AUTOMATION_RUN_RETRY_MAX = 3;
export const PROJECT_AUTOMATION_RECOMMENDATIONS_MAX = 3;
export const PROJECT_AUTOMATION_GOAL_FANOUT_MAX = 50;

export const PROJECT_AUTOMATION_RECOMMENDATION_TEMPLATE_KEYS = [
  'overdue_escalate',
  'subtasks_done_complete',
  'urgent_bug_alert',
  'triage_vy_suggest',
  'pr_merged_done',
  'cycle_release_notes',
] as const;
export type ProjectAutomationRecommendationTemplateKey =
  (typeof PROJECT_AUTOMATION_RECOMMENDATION_TEMPLATE_KEYS)[number];
export const zProjectAutomationRecommendationTemplateKey = z.enum(PROJECT_AUTOMATION_RECOMMENDATION_TEMPLATE_KEYS);

export const PROJECT_AUTOMATION_WAKE_EVENT = 'projects.automation.wake_requested';
export const PROJECTS_AUTOMATION_WAKE_TYPE = 'projects.automation_wake';
export const PROJECT_AUTOMATION_WEBHOOK_EVENT = 'projects.automation.webhook_requested';

export const PROJECT_AUTOMATION_TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled'] as const;
export type ProjectAutomationTaskStatus = (typeof PROJECT_AUTOMATION_TASK_STATUSES)[number];

export const PROJECT_AUTOMATION_TRIGGER_EVENTS = [
  'task.created',
  'task.status_changed',
  'task.priority_changed',
  'task.subtasks_all_done',
  'github.pr_merged',
  'triage.received',
  'cycle.completed',
  'task.overdue',
  'task.due_soon',
  'custom_field.changed',
  'meeting.minutes_published',
  'meeting.action_item_overdue',
  'goal.health_changed',
  'cycle.started',
  'milestone.completed',
  'budget.threshold_crossed',
] as const;
export type ProjectAutomationTriggerEvent = (typeof PROJECT_AUTOMATION_TRIGGER_EVENTS)[number];
export const zProjectAutomationTriggerEvent = z.enum(PROJECT_AUTOMATION_TRIGGER_EVENTS);

export const zProjectAutomationTriggerConfig = z.strictObject({
  daysBefore: z
    .number()
    .int()
    .min(PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN)
    .max(PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX)
    .optional(),
  fieldId: zId.optional(),
});
export type ProjectAutomationTriggerConfig = z.infer<typeof zProjectAutomationTriggerConfig>;

export function projectAutomationTriggerConfigProblem(
  triggerEvent: string,
  triggerConfig: ProjectAutomationTriggerConfig | undefined,
): string | null {
  if (!triggerConfig) return null;
  if (triggerConfig.daysBefore !== undefined && triggerEvent !== 'task.due_soon') {
    return 'daysBefore is only supported for task.due_soon rules';
  }
  if (triggerConfig.fieldId !== undefined && triggerEvent !== 'custom_field.changed') {
    return 'fieldId is only supported for custom_field.changed rules';
  }
  return null;
}

export const PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_EVENTS = [
  'goal.health_changed',
  'cycle.started',
  'milestone.completed',
  'budget.threshold_crossed',
] as const;
export type ProjectAutomationProjectLevelTriggerEvent = (typeof PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_EVENTS)[number];
export const isProjectAutomationProjectLevelTrigger = (
  event: string,
): event is ProjectAutomationProjectLevelTriggerEvent =>
  (PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_EVENTS as readonly string[]).includes(event);
export const PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_ACTION_TYPES = [
  'create_task',
  'notify_member',
  'emit_webhook',
  'wake_mcp_agent',
  'post_comms_message',
] as const;

export const PROJECT_AUTOMATION_GOAL_HEALTH_VALUES = ['on_track', 'at_risk', 'off_track'] as const;
export type ProjectAutomationGoalHealthValue = (typeof PROJECT_AUTOMATION_GOAL_HEALTH_VALUES)[number];
export const zProjectAutomationGoalHealthValue = z.enum(PROJECT_AUTOMATION_GOAL_HEALTH_VALUES);

// The two meeting events (#7090): they start from a meeting, not from a task, so a rule that holds one has no condition (a condition reads a task) and may only run the actions below, which need no task and
// carry no meeting text: the task a rule creates, a notice, an outbound webhook. A wake of an MCP agent is allowed in the rule but is not sent for these events yet.
export const PROJECT_AUTOMATION_MEETING_TRIGGER_EVENTS = ['meeting.minutes_published', 'meeting.action_item_overdue'] as const;
export type ProjectAutomationMeetingTriggerEvent = (typeof PROJECT_AUTOMATION_MEETING_TRIGGER_EVENTS)[number];
export const isProjectAutomationMeetingTrigger = (event: string): event is ProjectAutomationMeetingTriggerEvent =>
  (PROJECT_AUTOMATION_MEETING_TRIGGER_EVENTS as readonly string[]).includes(event);
export const PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES = [
  'create_task',
  'notify_member',
  'emit_webhook',
  'wake_mcp_agent',
  'post_comms_message',
] as const;
export const PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX = 200;
export const PROJECT_AUTOMATION_MEETING_RULES_MAX = 200;

export const PROJECT_AUTOMATION_RUN_STATUSES = ['applied', 'deferred_locked', 'skipped', 'failed'] as const;
export type ProjectAutomationRunStatus = (typeof PROJECT_AUTOMATION_RUN_STATUSES)[number];
export const zProjectAutomationRunStatus = z.enum(PROJECT_AUTOMATION_RUN_STATUSES);

export const PROJECT_AUTOMATION_PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export type ProjectAutomationProposalStatus = (typeof PROJECT_AUTOMATION_PROPOSAL_STATUSES)[number];
export const zProjectAutomationProposalStatus = z.enum(PROJECT_AUTOMATION_PROPOSAL_STATUSES);

export const PROJECT_AUTOMATION_PROPOSAL_ACTION_TYPES = [
  'send_portal_reply',
  'bulk_edit',
  'change_committed_due_date',
  'triage_suggest',
  'summarize_thread',
  'draft_subtasks',
  'draft_release_notes',
  'draft_portal_reply',
  'create_milestone_invoice_draft',
] as const;
export type ProjectAutomationProposalActionType = (typeof PROJECT_AUTOMATION_PROPOSAL_ACTION_TYPES)[number];
export const zProjectAutomationProposalActionType = z.enum(PROJECT_AUTOMATION_PROPOSAL_ACTION_TYPES);

export const PROJECT_AUTOMATION_VY_ACTION_TYPES = [
  'triage_suggest',
  'summarize_thread',
  'draft_subtasks',
  'draft_release_notes',
  'draft_portal_reply',
] as const;
export type ProjectAutomationVyActionType = (typeof PROJECT_AUTOMATION_VY_ACTION_TYPES)[number];
export const zProjectAutomationVyActionType = z.enum(PROJECT_AUTOMATION_VY_ACTION_TYPES);

export const PROJECT_AUTOMATION_CONDITION_FIELDS = [
  'status',
  'priority',
  'column_id',
  'assignee_user_id',
  'label_id',
  'cycle_id',
  'milestone_id',
  'issue_type',
  'overdue_days',
  'goal_health',
  'custom_field',
] as const;
export type ProjectAutomationConditionField = (typeof PROJECT_AUTOMATION_CONDITION_FIELDS)[number];
export const zProjectAutomationConditionField = z.enum(PROJECT_AUTOMATION_CONDITION_FIELDS);

export const PROJECT_AUTOMATION_CONDITION_OPS = [
  'eq',
  'neq',
  'in',
  'not_in',
  'is_set',
  'is_empty',
  'gte',
  'lte',
] as const;
export type ProjectAutomationConditionOp = (typeof PROJECT_AUTOMATION_CONDITION_OPS)[number];
export const zProjectAutomationConditionOp = z.enum(PROJECT_AUTOMATION_CONDITION_OPS);

export const PROJECT_AUTOMATION_NOTIFY_TARGETS = [
  'assignee',
  'creator',
  'project_owner',
  'specific_member',
] as const;
export type ProjectAutomationNotifyTarget = (typeof PROJECT_AUTOMATION_NOTIFY_TARGETS)[number];
export const zProjectAutomationNotifyTarget = z.enum(PROJECT_AUTOMATION_NOTIFY_TARGETS);

export const PROJECT_AUTOMATION_AI_STATES = ['used', 'off', 'paused', 'budget', 'busy', 'empty', 'refused', 'failed'] as const;
export type ProjectAutomationAiState = (typeof PROJECT_AUTOMATION_AI_STATES)[number];
export const zProjectAutomationAiState = z.enum(PROJECT_AUTOMATION_AI_STATES);

export function automationUtf8Bytes(raw: string): number {
  return new TextEncoder().encode(raw).length;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strict HTTPS-only webhook URL validator. Rejects non-HTTPS, credentials, and control characters;
 * runtime egress guard additionally blocks private/loopback DNS/IP targets.
 */
export function normalizeSafeHttpsAutomationUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PROJECT_AUTOMATION_WEBHOOK_URL_MAX) return null;
  if (hasControlChar(trimmed)) return null;
  if (!/^https:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  return trimmed;
}

export const zProjectAutomationCondition = z
  .strictObject({
    field: zProjectAutomationConditionField,
    op: zProjectAutomationConditionOp,
    customFieldId: zId.optional(),
    value: z.union([z.string().max(500), z.number().finite(), z.boolean(), z.array(z.string().max(120)).max(30)]).nullable().optional(),
  })
  .superRefine((cond, ctx) => {
    if (cond.field === 'custom_field' && !cond.customFieldId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'customFieldId required for custom_field condition' });
    }
    if (cond.field !== 'custom_field' && cond.customFieldId !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'customFieldId allowed only on custom_field condition' });
    }
    if ((cond.op === 'in' || cond.op === 'not_in') && !Array.isArray(cond.value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'array value required for in/not_in operator' });
    }
    if (cond.field === 'goal_health') {
      if (cond.op === 'gte' || cond.op === 'lte') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'goal_health condition does not support gte/lte' });
      } else if (cond.op === 'eq' || cond.op === 'neq') {
        if (
          typeof cond.value !== 'string' ||
          !(PROJECT_AUTOMATION_GOAL_HEALTH_VALUES as readonly string[]).includes(cond.value)
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'goal_health condition requires on_track, at_risk, or off_track',
          });
        }
      } else if (cond.op === 'in' || cond.op === 'not_in') {
        if (
          !Array.isArray(cond.value) ||
          cond.value.length === 0 ||
          cond.value.some((v) => !(PROJECT_AUTOMATION_GOAL_HEALTH_VALUES as readonly string[]).includes(v))
        ) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'goal_health array condition requires on_track, at_risk, or off_track values',
          });
        }
      }
    }
  });
export type ProjectAutomationCondition = z.infer<typeof zProjectAutomationCondition>;

export const zProjectAutomationAction = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('set_status'), status: zTaskStatus }),
  z.strictObject({ type: z.literal('set_column'), columnId: zId }),
  z.strictObject({ type: z.literal('set_priority'), priority: zProjectTaskPriority }),
  z.strictObject({ type: z.literal('assign_member'), userId: zId.nullable() }),
  z.strictObject({ type: z.literal('add_label'), labelId: zId }),
  z.strictObject({ type: z.literal('remove_label'), labelId: zId }),
  z.strictObject({
    type: z.literal('set_custom_field'),
    fieldId: zId,
    textValue: z.string().max(500).nullable().optional(),
    numericValue: z.string().regex(/^-?\d{1,14}(\.\d{1,4})?$/).nullable().optional(),
    currencyCode: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
    dateValue: zLocalDate.nullable().optional(),
    boolValue: z.boolean().nullable().optional(),
    optionKeys: z.array(z.string().trim().min(1).max(40)).max(30).nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('create_subtasks_from_template'),
    templateId: zId.nullable().optional(),
    titles: z.array(z.string().trim().min(1).max(200)).max(PROJECT_AUTOMATION_SUBTASKS_MAX).optional(),
  }),
  z.strictObject({ type: z.literal('move_to_next_cycle') }),
  // A new task in the rule's project (#7090). Every field is fixed by the rule: the title, the priority, the board column and the assignee are what a member typed in the builder, never text taken from an event.
  z.strictObject({
    type: z.literal('create_task'),
    title: z.string().trim().min(1).max(PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX),
    priority: zProjectTaskPriority.optional(),
    columnId: zId.nullable().optional(),
    assignUserId: zId.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('notify_member'),
    target: zProjectAutomationNotifyTarget,
    userId: zId.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal('emit_webhook'),
    url: z.string().trim().min(1).max(PROJECT_AUTOMATION_WEBHOOK_URL_MAX).refine((u) => normalizeSafeHttpsAutomationUrl(u) !== null, {
      message: 'HTTPS URL required',
    }),
  }),
  z.strictObject({
    type: z.literal('post_comms_message'),
    messageTemplate: z.string().trim().min(1).max(PROJECT_AUTOMATION_COMMS_MESSAGE_MAX),
  }),
  z.strictObject({
    type: z.literal('wake_mcp_agent'),
    grantId: zId.nullable().optional(),
  }),
  z.strictObject({ type: z.literal('vy_triage_suggest') }),
  z.strictObject({ type: z.literal('vy_summarize_thread') }),
  z.strictObject({ type: z.literal('vy_draft_subtasks') }),
  z.strictObject({ type: z.literal('vy_draft_release_notes') }),
  z.strictObject({ type: z.literal('vy_draft_portal_reply'), feedbackId: zId.nullable().optional() }),
]);
export type ProjectAutomationAction = z.infer<typeof zProjectAutomationAction>;

export const zProjectAutomationConditionsList = z
  .array(zProjectAutomationCondition)
  .max(PROJECT_AUTOMATION_CONDITIONS_MAX)
  .refine((items) => automationUtf8Bytes(JSON.stringify(items)) <= PROJECT_AUTOMATION_CONDITIONS_MAX_BYTES, {
    message: 'Conditions JSON exceeds byte limit',
  });

export const zProjectAutomationActionsList = z
  .array(zProjectAutomationAction)
  .min(1)
  .max(PROJECT_AUTOMATION_ACTIONS_MAX)
  .refine((items) => automationUtf8Bytes(JSON.stringify(items)) <= PROJECT_AUTOMATION_ACTIONS_MAX_BYTES, {
    message: 'Actions JSON exceeds byte limit',
  });

/**
 * Why a rule with a meeting trigger may not be saved, or null (#7090). A meeting event has no task, so the rule has no condition and runs only the actions that need none. A rule with another trigger is not restricted here.
 */
export function projectAutomationMeetingRuleProblem(
  triggerEvent: string,
  conditions: readonly unknown[],
  actions: ReadonlyArray<{ type: string }>,
): string | null {
  if (!isProjectAutomationMeetingTrigger(triggerEvent)) return null;
  if (conditions.length > 0) return 'A rule that starts from a meeting has no condition';
  const allowed: readonly string[] = PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES;
  const bad = actions.find((a) => !allowed.includes(a.type));
  return bad ? `A rule that starts from a meeting cannot run ${bad.type}` : null;
}

/**
 * Why a rule with a project-level trigger (goal.health_changed, cycle.started, milestone.completed,
 * budget.threshold_crossed) may not be saved, or null (Wave 15E Slice 3, #7479; Wave 25 Slice 2, #9541).
 * These events have no source task, so only project-level actions are permitted; goal.health_changed
 * allows only goal_health conditions, while cycle.started, milestone.completed, and
 * budget.threshold_crossed accept no task conditions.
 */
export function projectAutomationProjectLevelRuleProblem(
  triggerEvent: string,
  conditions: ReadonlyArray<{ field: string }>,
  actions: ReadonlyArray<{ type: string; target?: string }>,
): string | null {
  if (!isProjectAutomationProjectLevelTrigger(triggerEvent)) {
    const goalCond = conditions.find((c) => c.field === 'goal_health');
    if (goalCond) return 'goal_health condition is only supported on goal.health_changed rules';
    return null;
  }
  if (triggerEvent === 'goal.health_changed') {
    const badCond = conditions.find((c) => c.field !== 'goal_health');
    if (badCond) return `A goal.health_changed rule only supports goal_health conditions (not ${badCond.field})`;
  } else if (conditions.length > 0) {
    return `A ${triggerEvent} rule does not support task conditions`;
  }
  const allowed: readonly string[] = PROJECT_AUTOMATION_PROJECT_LEVEL_TRIGGER_ACTION_TYPES;
  const badAction = actions.find((a) => !allowed.includes(a.type));
  if (badAction) return `A ${triggerEvent} rule cannot run task-only action ${badAction.type}`;
  if (triggerEvent === 'budget.threshold_crossed') {
    const badNotify = actions.find(
      (a) => a.type === 'notify_member' && (a.target === 'assignee' || a.target === 'creator'),
    );
    if (badNotify) {
      return 'A budget.threshold_crossed notify_member action requires project_owner or specific_member';
    }
  }
  return null;
}

export const zProjectAutomationRule = z.object({
  id: zId,
  projectId: zId,
  name: z.string(),
  description: z.string().nullable(),
  triggerEvent: zProjectAutomationTriggerEvent,
  triggerConfig: zProjectAutomationTriggerConfig.optional(),
  conditions: z.array(zProjectAutomationCondition),
  actions: z.array(zProjectAutomationAction),
  enabled: z.boolean(),
  aiDrafted: z.boolean(),
  position: z.number().int(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastRunAt: z.string().nullable().optional(),
  lastRunStatus: zProjectAutomationRunStatus.nullable().optional(),
  recentFailedCount: z.number().int().nonnegative().optional(),
});
export type ProjectAutomationRuleView = z.infer<typeof zProjectAutomationRule>;

export const zProjectAutomationRuleCreateFields = z.strictObject({
  projectId: zId,
  name: z.string().trim().min(1).max(PROJECT_AUTOMATION_RULE_NAME_MAX),
  description: z.string().trim().max(PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX).nullable().optional(),
  triggerEvent: zProjectAutomationTriggerEvent,
  triggerConfig: zProjectAutomationTriggerConfig.optional(),
  conditions: zProjectAutomationConditionsList.default([]),
  actions: zProjectAutomationActionsList,
  enabled: z.boolean().default(true),
  aiDrafted: z.boolean().default(false),
  position: z.number().int().min(0).max(10000).optional(),
});
export const zProjectAutomationRuleCreateInput = zProjectAutomationRuleCreateFields.extend({ idempotencyKey: zId });
export type ProjectAutomationRuleCreateInput = z.input<typeof zProjectAutomationRuleCreateFields>;

export const zProjectAutomationRuleUpdateFields = z.strictObject({
  projectId: zId,
  ruleId: zId,
  name: z.string().trim().min(1).max(PROJECT_AUTOMATION_RULE_NAME_MAX).optional(),
  description: z.string().trim().max(PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX).nullable().optional(),
  triggerEvent: zProjectAutomationTriggerEvent.optional(),
  triggerConfig: zProjectAutomationTriggerConfig.optional(),
  conditions: zProjectAutomationConditionsList.optional(),
  actions: zProjectAutomationActionsList.optional(),
  enabled: z.boolean().optional(),
  position: z.number().int().min(0).max(10000).optional(),
});
export const zProjectAutomationRuleUpdateInput = zProjectAutomationRuleUpdateFields.extend({ idempotencyKey: zId });
export type ProjectAutomationRuleUpdateInput = z.input<typeof zProjectAutomationRuleUpdateFields>;

export const zProjectAutomationRuleDeleteFields = z.strictObject({
  projectId: zId,
  ruleId: zId,
});
export const zProjectAutomationRuleDeleteInput = zProjectAutomationRuleDeleteFields.extend({ idempotencyKey: zId });
export type ProjectAutomationRuleDeleteInput = z.input<typeof zProjectAutomationRuleDeleteFields>;

export const zProjectAutomationRulesListInput = z.strictObject({
  projectId: zId,
});
export const zProjectAutomationRulesListResult = z.object({
  projectId: zId,
  enabledCount: z.number().int(),
  maxRules: z.number().int(),
  rules: z.array(zProjectAutomationRule),
});
export type ProjectAutomationRulesListResult = z.infer<typeof zProjectAutomationRulesListResult>;

export const zProjectAutomationRun = z.object({
  id: zId,
  projectId: zId,
  ruleId: zId,
  taskId: zId.nullable(),
  triggerEventId: zId,
  triggerEvent: zProjectAutomationTriggerEvent,
  depth: z.number().int(),
  status: zProjectAutomationRunStatus,
  detail: z.record(z.string(), z.unknown()),
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ruleName: z.string().nullable().optional(),
  taskKey: z.string().nullable().optional(),
  taskTitle: z.string().nullable().optional(),
});
export type ProjectAutomationRunView = z.infer<typeof zProjectAutomationRun>;

export const zProjectAutomationRunsListInput = z.strictObject({
  projectId: zId,
  ruleId: zId.optional(),
  status: zProjectAutomationRunStatus.optional(),
  limit: z.number().int().min(1).max(PROJECT_AUTOMATION_RUNS_LIST_MAX).default(PROJECT_AUTOMATION_RUNS_LIST_DEFAULT),
});
export const zProjectAutomationRunsListResult = z.object({
  projectId: zId,
  runs: z.array(zProjectAutomationRun),
});
export type ProjectAutomationRunsListResult = z.infer<typeof zProjectAutomationRunsListResult>;

export const zProjectAutomationRecommendation = z.strictObject({
  templateKey: zProjectAutomationRecommendationTemplateKey,
  triggerEvent: zProjectAutomationTriggerEvent,
  tier: z.union([z.literal(1), z.literal(2)]),
  signalCount: z.number().int().positive(),
});
export type ProjectAutomationRecommendation = z.infer<typeof zProjectAutomationRecommendation>;

export const zProjectAutomationRecommendationsInput = z.strictObject({
  projectId: zId,
});
export type ProjectAutomationRecommendationsInput = z.input<typeof zProjectAutomationRecommendationsInput>;

export const zProjectAutomationRecommendationsResult = z.object({
  projectId: zId,
  recommendations: z.array(zProjectAutomationRecommendation).max(PROJECT_AUTOMATION_RECOMMENDATIONS_MAX),
});
export type ProjectAutomationRecommendationsResult = z.infer<typeof zProjectAutomationRecommendationsResult>;

export const zProjectAutomationRunRetryFields = z.strictObject({
  projectId: zId,
  runId: zId,
});
export const zProjectAutomationRunRetryInput = zProjectAutomationRunRetryFields.extend({ idempotencyKey: zId });
export type ProjectAutomationRunRetryInput = z.input<typeof zProjectAutomationRunRetryFields>;

export const zProjectAutomationProposal = z.object({
  id: zId,
  projectId: zId,
  ruleId: zId.nullable(),
  runId: zId.nullable(),
  taskId: zId.nullable(),
  milestoneId: zId.nullable().optional(),
  actionType: zProjectAutomationProposalActionType,
  title: z.string().nullable(),
  reason: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()),
  status: zProjectAutomationProposalStatus,
  tainted: z.literal(true),
  decidedBy: zId.nullable(),
  decidedAt: z.string().nullable(),
  decisionNote: z.string().nullable(),
  expiresAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  ruleName: z.string().nullable().optional(),
  taskKey: z.string().nullable().optional(),
  taskTitle: z.string().nullable().optional(),
});
export type ProjectAutomationProposalView = z.infer<typeof zProjectAutomationProposal>;

export const zProjectAutomationProposalsListInput = z.strictObject({
  projectId: zId,
  proposalId: zId.optional(),
  status: zProjectAutomationProposalStatus.optional(),
  taskId: zId.optional(),
  milestoneId: zId.optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(PROJECT_AUTOMATION_PROPOSALS_LIST_MAX)
    .default(PROJECT_AUTOMATION_PROPOSALS_LIST_DEFAULT),
});
export const zProjectAutomationProposalsListResult = z.object({
  projectId: zId,
  proposals: z.array(zProjectAutomationProposal),
});
export type ProjectAutomationProposalsListResult = z.infer<typeof zProjectAutomationProposalsListResult>;

export const zProjectAutomationProposalCreateFields = z.strictObject({
  projectId: zId,
  ruleId: zId.nullable().optional(),
  runId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  actionType: zProjectAutomationProposalActionType,
  title: z.string().trim().max(PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX).nullable().optional(),
  reason: z.string().trim().max(PROJECT_AUTOMATION_REASON_MAX).nullable().optional(),
  payload: z
    .record(z.string(), z.unknown())
    .refine((p) => automationUtf8Bytes(JSON.stringify(p)) <= 16384, { message: 'Proposal payload exceeds byte limit' }),
  expiresAt: z.string().datetime().nullable().optional(),
});
export const zProjectAutomationProposalCreateInput = zProjectAutomationProposalCreateFields.extend({ idempotencyKey: zId });
export type ProjectAutomationProposalCreateInput = z.input<typeof zProjectAutomationProposalCreateFields>;

export const zProjectAutomationProposalDecideFields = z.strictObject({
  projectId: zId,
  proposalId: zId,
  decisionNote: z.string().trim().max(PROJECT_AUTOMATION_DECISION_NOTE_MAX).nullable().optional(),
});
export const zProjectAutomationProposalDecideInput = zProjectAutomationProposalDecideFields.extend({ idempotencyKey: zId });
export type ProjectAutomationProposalDecideInput = z.input<typeof zProjectAutomationProposalDecideFields>;

export const zProjectAutomationProposalApproveFields = zProjectAutomationProposalDecideFields.extend({
  expectedUpdatedAt: z.iso.datetime({ offset: true }).max(64).optional(),
});
export const zProjectAutomationProposalApproveInput = zProjectAutomationProposalApproveFields.extend({ idempotencyKey: zId });
export type ProjectAutomationProposalApproveInput = z.input<typeof zProjectAutomationProposalApproveFields>;

export const zProjectAutomationProposalApproveResult = z.object({
  proposal: zProjectAutomationProposal,
  appliedCount: z.number().int(),
});
export type ProjectAutomationProposalApproveResult = z.infer<typeof zProjectAutomationProposalApproveResult>;

export const zProjectAutomationProposalUpdateDraftFields = z.strictObject({
  projectId: zId,
  proposalId: zId,
  title: z.string().trim().max(PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX).nullable().optional(),
  reason: z.string().trim().max(PROJECT_AUTOMATION_REASON_MAX).nullable().optional(),
  payload: z
    .record(z.string(), z.unknown())
    .refine((p) => automationUtf8Bytes(JSON.stringify(p)) <= 16384, { message: 'Proposal payload exceeds byte limit' }),
});
export const zProjectAutomationProposalUpdateDraftInput = zProjectAutomationProposalUpdateDraftFields.extend({
  idempotencyKey: zId,
});
export type ProjectAutomationProposalUpdateDraftInput = z.input<typeof zProjectAutomationProposalUpdateDraftFields>;

export const zProjectAutomationProposalHydrateVyInput = z.strictObject({
  projectId: zId,
  proposalId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectAutomationProposalHydrateVyInput = z.input<typeof zProjectAutomationProposalHydrateVyInput>;

export const zProjectAutomationProposalHydrateVyOutput = z.strictObject({
  proposal: zProjectAutomationProposal,
  usedAi: z.boolean(),
});
export type ProjectAutomationProposalHydrateVyOutput = z.infer<typeof zProjectAutomationProposalHydrateVyOutput>;

export const zProjectAutomationRuleDraft = z.strictObject({
  name: z.string().trim().min(1).max(PROJECT_AUTOMATION_RULE_NAME_MAX),
  description: z.string().trim().max(PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX).nullable(),
  triggerEvent: zProjectAutomationTriggerEvent,
  triggerConfig: zProjectAutomationTriggerConfig.optional(),
  conditions: z.array(zProjectAutomationCondition).max(PROJECT_AUTOMATION_CONDITIONS_MAX),
  actions: z.array(zProjectAutomationAction).min(1).max(PROJECT_AUTOMATION_ACTIONS_MAX),
  reason: z.string().trim().max(PROJECT_AUTOMATION_REASON_MAX).nullable(),
  tainted: z.literal(true),
});
export type ProjectAutomationRuleDraft = z.infer<typeof zProjectAutomationRuleDraft>;

export const zProjectAutomationDraftRuleInput = z.strictObject({
  projectId: zId,
  prompt: z.string().trim().min(1).max(PROJECT_AUTOMATION_PROMPT_MAX),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type ProjectAutomationDraftRuleInput = z.input<typeof zProjectAutomationDraftRuleInput>;

export const zProjectAutomationDraftRuleResult = z.object({
  ai: zProjectAutomationAiState,
  draft: zProjectAutomationRuleDraft.nullable(),
});
export type ProjectAutomationDraftRuleResult = z.infer<typeof zProjectAutomationDraftRuleResult>;

export const zProjectAutomationVySuggestion = z.strictObject({
  actionType: zProjectAutomationVyActionType,
  title: z.string().trim().max(PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX).nullable(),
  reason: z.string().trim().max(PROJECT_AUTOMATION_REASON_MAX).nullable(),
  triage: z
    .strictObject({
      issueType: zProjectTaskIssueType.nullable(),
      priority: zProjectTaskPriority.nullable(),
      labelIds: z.array(zId).max(10),
    })
    .nullable()
    .optional(),
  summaryText: z.string().trim().max(PROJECT_AUTOMATION_THREAD_SUMMARY_MAX).nullable().optional(),
  subtaskTitles: z.array(z.string().trim().min(1).max(200)).max(PROJECT_AUTOMATION_SUBTASKS_MAX).nullable().optional(),
  releaseNotesMd: z.string().trim().max(PROJECT_AUTOMATION_RELEASE_NOTES_MAX).nullable().optional(),
  portalReplyBody: z.string().trim().max(PROJECT_AUTOMATION_PORTAL_REPLY_MAX).nullable().optional(),
  tainted: z.literal(true),
});
export type ProjectAutomationVySuggestion = z.infer<typeof zProjectAutomationVySuggestion>;

export const zProjectAutomationVySuggestInput = z.strictObject({
  projectId: zId,
  taskId: zId.optional(),
  feedbackId: zId.optional(),
  cycleId: zId.optional(),
  actionType: zProjectAutomationVyActionType,
  language: z.enum(['vi', 'en']).default('vi'),
  saveProposal: z.boolean().default(false),
  idempotencyKey: zId.optional(),
});
export type ProjectAutomationVySuggestInput = z.input<typeof zProjectAutomationVySuggestInput>;

export const zProjectAutomationVySuggestResult = z.object({
  ai: zProjectAutomationAiState,
  suggestion: zProjectAutomationVySuggestion.nullable(),
  savedProposal: zProjectAutomationProposal.nullable(),
});
export type ProjectAutomationVySuggestResult = z.infer<typeof zProjectAutomationVySuggestResult>;

export const zProjectAutomationDispatchInput = z
  .strictObject({
    projectId: zId.optional(),
    taskId: zId.optional(),
    cycleId: zId.optional(),
    milestoneId: zId.optional(),
    goalId: zId.optional(),
    goalHealth: zProjectAutomationGoalHealthValue.optional(),
    triageItemId: zId.optional(),
    // A meeting event (#7090): the meeting by id and the rules the worker found whose owner may read it (it asks the database, as the owner, before it dispatches). Both only for a meeting trigger.
    meetingId: zId.optional(),
    ruleIds: z.array(zId).min(1).max(PROJECT_AUTOMATION_MEETING_RULES_MAX).optional(),
    // The action item an overdue meeting event is about (#7090): its id and due date (YYYY-MM-DD, #7597) only. Required/allowed only for meeting.action_item_overdue.
    actionItemId: zId.optional(),
    dueOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    fieldId: zId.optional(),
    triggerEventId: zId,
    triggerEvent: zProjectAutomationTriggerEvent,
    depth: z.number().int().min(0).max(PROJECT_AUTOMATION_RECURSION_DEPTH_MAX).default(0),
    triggeredAt: z.string().datetime().optional(),
    overdueDays: z.number().int().min(0).max(3650).optional(),
    changedFields: z.array(z.string().max(64)).max(32).optional(),
    prMergedTitle: z.string().max(300).optional(),
  })
  .superRefine((input, ctx) => {
    const meeting = isProjectAutomationMeetingTrigger(input.triggerEvent);
    if (meeting) {
      if (!input.projectId || !input.meetingId || !input.ruleIds) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A meeting trigger needs projectId, meetingId and ruleIds' });
      }
      if (input.taskId || input.cycleId || input.triageItemId) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A meeting trigger has no task, cycle or triage item' });
      }
    } else if (input.meetingId || input.ruleIds) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'meetingId and ruleIds are only for a meeting trigger' });
    }
    if (input.triggerEvent === 'meeting.action_item_overdue') {
      if (!input.actionItemId) ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'The overdue meeting trigger needs actionItemId' });
    } else if (input.actionItemId) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'actionItemId is only for the overdue meeting trigger' });
    }
    if (input.dueOn && input.triggerEvent !== 'meeting.action_item_overdue' && input.triggerEvent !== 'task.due_soon') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'dueOn is only supported for overdue meeting and due_soon triggers' });
    }
    if (input.fieldId && input.triggerEvent !== 'custom_field.changed') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'fieldId is only supported for custom_field.changed trigger' });
    }
  });
export type ProjectAutomationDispatchInput = z.input<typeof zProjectAutomationDispatchInput>;

export const zProjectAutomationPendingWebhook = z.strictObject({
  runId: zId,
  projectId: zId,
  ruleId: zId,
  taskId: zId.nullable(),
  url: z.string(),
  triggerEvent: zProjectAutomationTriggerEvent,
  triggeredAt: z.string(),
});
export type ProjectAutomationPendingWebhook = z.infer<typeof zProjectAutomationPendingWebhook>;

export const zProjectAutomationPendingWake = z.strictObject({
  runId: zId,
  projectId: zId,
  ruleId: zId,
  taskId: zId.nullable(),
  grantId: zId.nullable(),
  triggerEvent: zProjectAutomationTriggerEvent,
  priority: zProjectTaskPriority.nullable(),
  status: zTaskStatus.nullable(),
  triggeredAt: z.string(),
});
export type ProjectAutomationPendingWake = z.infer<typeof zProjectAutomationPendingWake>;

export const zProjectAutomationDispatchResult = z.object({
  evaluated: z.number().int(),
  applied: z.number().int(),
  deferredLocked: z.number().int(),
  skipped: z.number().int(),
  pendingWebhooks: z.array(zProjectAutomationPendingWebhook),
  pendingWakes: z.array(zProjectAutomationPendingWake),
  pendingVyActions: z.array(
    z.strictObject({
      runId: zId,
      projectId: zId,
      ruleId: zId,
      taskId: zId.nullable(),
      actionType: zProjectAutomationVyActionType,
      feedbackId: zId.nullable(),
    }),
  ),
});
export type ProjectAutomationDispatchResult = z.infer<typeof zProjectAutomationDispatchResult>;

export const zProjectAutomationRunRetryResult = z.object({
  retriedFromRunId: zId,
  attempt: z.number().int().min(1).max(PROJECT_AUTOMATION_RUN_RETRY_MAX),
  triggerEventId: zId,
  run: zProjectAutomationRun.nullable(),
  dispatch: zProjectAutomationDispatchResult,
});
export type ProjectAutomationRunRetryResult = z.infer<typeof zProjectAutomationRunRetryResult>;

export const zProjectsAutomationWakeData = z.strictObject({
  project_id: zId,
  task_id: zId.optional(),
  rule_id: zId,
  trigger_event: zProjectAutomationTriggerEvent,
  priority: zProjectTaskPriority.optional(),
  status: z.enum(PROJECT_AUTOMATION_TASK_STATUSES).optional(),
  triggered_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/),
});
export type ProjectsAutomationWakeData = z.infer<typeof zProjectsAutomationWakeData>;

export const zProjectAutomationWakeQueueInput = z.strictObject({
  runId: zId,
  projectId: zId,
  ruleId: zId,
  taskId: zId.nullable().optional(),
  grantId: zId.nullable().optional(),
  triggerEvent: zProjectAutomationTriggerEvent,
  priority: zProjectTaskPriority.nullable().optional(),
  status: zTaskStatus.nullable().optional(),
  triggeredAt: z.string(),
});

export const zProjectAutomationWebhookQueueInput = z.strictObject({
  runId: zId,
  projectId: zId,
  ruleId: zId,
  taskId: zId.nullable().optional(),
  url: z.string().trim().min(1).max(PROJECT_AUTOMATION_WEBHOOK_URL_MAX),
  triggerEvent: zProjectAutomationTriggerEvent,
  triggeredAt: z.string(),
});

export const zProjectAutomationSimulateInput = z.strictObject({
  projectId: zId,
  triggerEvent: zProjectAutomationTriggerEvent,
  triggerConfig: zProjectAutomationTriggerConfig.optional(),
  conditions: zProjectAutomationConditionsList.default([]),
  actions: zProjectAutomationActionsList,
});
export type ProjectAutomationSimulateInput = z.input<typeof zProjectAutomationSimulateInput>;

export const zProjectAutomationSimulateMatch = z.strictObject({
  taskId: zId,
  key: z.string().nullable(),
  title: z.string(),
  status: z.string(),
  priority: z.string(),
});
export type ProjectAutomationSimulateMatch = z.infer<typeof zProjectAutomationSimulateMatch>;

export const zProjectAutomationSimulateActionPreview = z.strictObject({
  type: z.string(),
  tier: z.union([z.literal(1), z.literal(2)]),
  previewMessage: z.string().max(1000).optional(),
});
export type ProjectAutomationSimulateActionPreview = z.infer<typeof zProjectAutomationSimulateActionPreview>;

export const zProjectAutomationSimulateResult = z.strictObject({
  evaluatedCount: z.number().int().nonnegative(),
  matchedCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  matches: z.array(zProjectAutomationSimulateMatch),
  plannedActions: z.array(zProjectAutomationSimulateActionPreview),
});
export type ProjectAutomationSimulateResult = z.infer<typeof zProjectAutomationSimulateResult>;

export const zProjectAutomationSlaSummaryInput = z.strictObject({
  projectId: zId,
  triageSlaHours: z
    .number()
    .int()
    .min(1)
    .max(PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_MAX)
    .default(PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_DEFAULT),
});
export type ProjectAutomationSlaSummaryInput = z.input<typeof zProjectAutomationSlaSummaryInput>;

export const zProjectAutomationSlaBreachedItem = z.strictObject({
  id: zId,
  kind: z.enum(['task', 'triage']),
  title: z.string(),
  priority: zProjectTaskPriority,
  ageHours: z.number().int().nonnegative(),
  overdueDays: z.number().int().nonnegative(),
});
export type ProjectAutomationSlaBreachedItem = z.infer<typeof zProjectAutomationSlaBreachedItem>;

export const zProjectAutomationSlaSummaryResult = z.strictObject({
  projectId: zId,
  overdueTasksCount: z.number().int().nonnegative(),
  overdue2dCount: z.number().int().nonnegative(),
  unassignedUrgentTasksCount: z.number().int().nonnegative(),
  pendingTriageCount: z.number().int().nonnegative(),
  pendingTriageBreachingSlaCount: z.number().int().nonnegative(),
  triageSlaHours: z.number().int().min(1).max(PROJECT_AUTOMATION_SLA_TRIAGE_HOURS_MAX),
  activeSlaRulesCount: z.number().int().nonnegative(),
  hasCommsEscalationRule: z.boolean(),
  breachedItems: z.array(zProjectAutomationSlaBreachedItem).max(PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX),
});
export type ProjectAutomationSlaSummaryResult = z.infer<typeof zProjectAutomationSlaSummaryResult>;

export const zProjectAutomationRecordEsignCompletedInput = z.strictObject({
  projectId: zId,
  envelopeId: zId,
  eventId: zId,
  certificateCode: z.string().trim().max(64).nullable().optional(),
});
export type ProjectAutomationRecordEsignCompletedInput = z.input<typeof zProjectAutomationRecordEsignCompletedInput>;

export const zProjectAutomationRecordEsignCompletedResult = z.strictObject({
  recorded: z.boolean(),
  deduplicated: z.boolean(),
  notified: z.number().int().nonnegative(),
  channelId: zId.nullable(),
  threadId: zId.nullable(),
  messageId: zId.nullable(),
  milestoneId: zId.nullable().optional(),
  proposalId: zId.nullable().optional(),
});
export type ProjectAutomationRecordEsignCompletedResult = z.infer<typeof zProjectAutomationRecordEsignCompletedResult>;

export const zProjectAutomationBoardStatus = zProjectColumnStatus;
export const BOARD_AUTOMATION_STATUSES = BOARD_TASK_STATUSES;
