// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3): Projects 2-Tier AI-Friendly Automation engine.
// Tier 1 deterministic rules execute inside Runtime.execute() with zero AI tokens, idempotency per (org_id, rule_id, trigger_event_id),
// recursion guard (max depth <= 2), 25 enabled rules/project cap, and active agent lease lock respect (deferred_locked).
// Tier 2 @Vy outputs are read-only sources (zero DB writes without human approval via project_automation_proposal).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { kernelManifest, notifyMembers } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_COMMS_MESSAGE_MAX,
  PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN,
  PROJECT_AUTOMATION_GOAL_HEALTH_VALUES,
  PROJECT_AUTOMATION_PROPOSALS_LIST_DEFAULT,
  PROJECT_AUTOMATION_RECOMMENDATIONS_MAX,
  PROJECT_AUTOMATION_RECURSION_DEPTH_MAX,
  PROJECT_AUTOMATION_RUN_RETRY_MAX,
  PROJECT_AUTOMATION_RULES_ENABLED_MAX,
  PROJECT_AUTOMATION_RUNS_LIST_DEFAULT,
  PROJECT_AUTOMATION_SIMULATE_TASKS_MAX,
  PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX,
  PROJECT_AUTOMATION_SUBTASKS_MAX,
  PROJECT_AUTOMATION_PORTAL_REPLY_MAX,
  PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  PROJECT_MILESTONE_INVOICE_REF_MAX,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_SUB_ISSUES_MAX,
  auditValue,
  automationUtf8Bytes,
  formatProjectTaskKey,
  normalizeSafeHttpsAutomationUrl,
  tableWrite,
  isProjectAutomationMeetingTrigger,
  isProjectAutomationProjectLevelTrigger,
  projectAutomationMeetingRuleProblem,
  projectAutomationProjectLevelRuleProblem,
  projectAutomationTriggerConfigProblem,
  zProjectAutomationDispatchInput,
  zProjectAutomationDraftRuleInput,
  zProjectAutomationProposalApproveFields,
  zProjectAutomationProposalApproveResult,
  zProjectAutomationProposalCreateFields,
  zProjectAutomationProposalDecideFields,
  zProjectAutomationProposalsListInput,
  zProjectAutomationProposalUpdateDraftFields,
  zProjectAutomationRecommendationsInput,
  zProjectAutomationRecordEsignCompletedInput,
  zProjectAutomationRuleCreateFields,
  zProjectAutomationRuleDeleteFields,
  zProjectAutomationRuleUpdateFields,
  zProjectAutomationRulesListInput,
  zProjectAutomationRunRetryFields,
  zProjectAutomationRunRetryResult,
  zProjectAutomationRunsListInput,
  zProjectAutomationSimulateInput,
  zProjectAutomationSlaSummaryInput,
  zProjectAutomationVySuggestInput,
  zProjectAutomationWakeQueueInput,
  zProjectAutomationWebhookQueueInput,
  zProjectMilestoneVatRate,
  zProjectTemplateTaskItem,
  zProjectTaskIssueType,
  zProjectTaskPriority,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectAutomationDispatchResult,
  type ProjectAutomationGoalHealthValue,
  type ProjectAutomationPendingWake,
  type ProjectAutomationPendingWebhook,
  type ProjectAutomationProposalActionType,
  type ProjectAutomationProposalApproveResult,
  type ProjectAutomationProposalStatus,
  type ProjectAutomationProposalView,
  type ProjectAutomationRecommendation,
  type ProjectAutomationRecommendationsResult,
  type ProjectAutomationRecordEsignCompletedResult,
  type ProjectAutomationRuleView,
  type ProjectAutomationRunRetryResult,
  type ProjectAutomationRunStatus,
  type ProjectAutomationRunView,
  type ProjectAutomationSimulateActionPreview,
  type ProjectAutomationSimulateMatch,
  type ProjectAutomationSimulateResult,
  type ProjectAutomationSlaBreachedItem,
  type ProjectAutomationSlaSummaryResult,
  type ProjectAutomationTriggerConfig,
  type ProjectAutomationTriggerEvent,
  type ProjectAutomationVyActionType,
  type ProjectCustomField,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneVatRate,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { Decimal, defaultSalesVatRate, money, reducedRateApplies } from '@ludy/l10n-vn';
import { z } from 'zod';
import { loadProjectColumns, resolveTaskColumnId } from './columns.ts';
import { applyBulkCustomFieldUpdates, loadProjectCustomFields, validateAndNormalizeCustomFieldWrite } from './custom-fields.ts';
import { loadCycle } from './cycles.ts';
import { allocateProjectTaskNumbers } from './github.ts';
import { syncTaskLabels, validateProjectLabelIds } from './labels.ts';
import { projectsManifest } from './manifest.ts';
import { MILESTONE_SELECT_COLUMNS, validateProjectMilestone, type MilestoneRow } from './milestones.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertNotArchived,
  canManageProject,
  formatMilestoneMoneyOutput,
  loadProject,
  memberProfilesMap,
  taskNotFound,
  userOf,
  type ProjectRow,
  type Trx,
} from './shared.ts';

type TaskStatus = 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done' | 'cancelled';

const TABLES = projectsManifest.tables;
const AUTOMATION_RULE = TABLES.ludy_projects.project_automation_rule;
const AUTOMATION_PROPOSAL = TABLES.ludy_projects.project_automation_proposal;
const VY_SUGGEST_COMMENTS_LIMIT = 20;
const VY_RELEASE_NOTES_TASKS_LIMIT = 40;
const DAY_MS = 86_400_000;
const AUTOMATION_CHAIN_NAMESPACE = '6d2e4c1b-5f3a-4b88-9a21-3c7e8b1a92d0';
const AUTOMATION_RETRY_NAMESPACE = '9e41b6a2-7c8d-4f10-8b3e-2a5d9f6c1e40';
const AUTOMATION_COMMS_MESSAGE_NAMESPACE = '3c9f72e1-6a4b-4d18-9e2a-8b5c1d7e4a30';
const AUTOMATION_ESIGN_COMPLETED_NAMESPACE = '7a1c4e92-3b5d-4f60-8c21-9d4e2a6f8b10';
const AUTOMATION_COMMS_INTERPOLATED_MAX = 1000;
const SAFE_CERTIFICATE_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const ALLOWLISTED_COMMS_PLACEHOLDER_RE =
  /\{\{(task\.key|task\.title|task\.priority|task\.status|project\.name|rule\.name|overdue\.days)\}\}/g;
const SLA_WATCHDOG_TRIGGER_EVENTS = new Set<string>([
  'task.overdue',
  'task.due_soon',
  'triage.received',
  'meeting.action_item_overdue',
]);

function vietnamCalendarDay(now: Date): string {
  return new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);
}

function calendarDaysBetweenYmd(fromYmd: string, toYmd: string): number {
  return Math.round((Date.parse(`${toYmd}T00:00:00Z`) - Date.parse(`${fromYmd}T00:00:00Z`)) / DAY_MS);
}

export function deriveDeterministicUuidV5(namespace: string, seed: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replace(/-/g, ''), 'hex'))
    .update(seed)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isHtmlTagStartChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2f ||
    code === 0x21 ||
    code === 0x3f
  );
}

function stripHtmlTagsLinear(raw: string): string {
  let out = '';
  let i = 0;
  let hasMoreClose = true;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '<' && hasMoreClose && i + 1 < raw.length && isHtmlTagStartChar(raw.charCodeAt(i + 1))) {
      const close = raw.indexOf('>', i + 2);
      if (close !== -1) {
        i = close + 1;
        continue;
      }
      hasMoreClose = false;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function sanitizeAutomationCommsText(raw: string): string {
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0)!;
    if (
      (code <= 0x1f && code !== 0x0a) ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    ) {
      continue;
    }
    out += ch;
  }
  return stripHtmlTagsLinear(out)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface AutomationCommsInterpolationContext {
  readonly projectName: string;
  readonly ruleName: string;
  readonly taskKey: string | null;
  readonly taskTitle: string | null;
  readonly taskPriority: string | null;
  readonly taskStatus: string | null;
  readonly overdueDays: number | null;
  readonly isMeetingTrigger: boolean;
  readonly redactTaskFields?: boolean;
}

export function interpolateAutomationCommsMessage(
  template: string,
  context: AutomationCommsInterpolationContext,
): string {
  const cleanProjectName = sanitizeAutomationCommsText(context.projectName);
  const cleanRuleName = sanitizeAutomationCommsText(context.ruleName);
  const redactTask = context.isMeetingTrigger || context.redactTaskFields === true;
  const replacements: Readonly<Record<string, string>> = redactTask
    ? {
        'task.key': '',
        'task.title': '',
        'task.priority': '',
        'task.status': '',
        'project.name': cleanProjectName,
        'rule.name': cleanRuleName,
        'overdue.days': '',
      }
    : {
        'task.key': context.taskKey ? sanitizeAutomationCommsText(context.taskKey) : '',
        'task.title': context.taskTitle ? sanitizeAutomationCommsText(context.taskTitle) : '',
        'task.priority': context.taskPriority ? sanitizeAutomationCommsText(context.taskPriority) : '',
        'task.status': context.taskStatus ? sanitizeAutomationCommsText(context.taskStatus) : '',
        'project.name': cleanProjectName,
        'rule.name': cleanRuleName,
        'overdue.days': context.overdueDays !== null ? String(Math.max(0, Math.floor(context.overdueDays))) : '',
      };

  const cleanTemplate = sanitizeAutomationCommsText(template);
  const rendered = sanitizeAutomationCommsText(
    cleanTemplate.replace(ALLOWLISTED_COMMS_PLACEHOLDER_RE, (_match, key: string) => replacements[key] ?? ''),
  );
  if (rendered.length > 0) {
    return rendered.slice(0, AUTOMATION_COMMS_INTERPOLATED_MAX);
  }
  const fallback = cleanRuleName ? `[Tự động hóa] ${cleanRuleName}` : '[Tự động hóa] Cảnh báo quy tắc';
  return fallback.slice(0, AUTOMATION_COMMS_INTERPOLATED_MAX);
}

function deriveChainedTriggerEventId(
  parentEventId: string,
  triggerEvent: ProjectAutomationTriggerEvent,
  targetTaskId: string,
  depth: number,
  extra?: string,
): string {
  const hash = createHash('sha1')
    .update(Buffer.from(AUTOMATION_CHAIN_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(extra ? `${parentEventId}:${depth}:${triggerEvent}:${targetTaskId}:${extra}` : `${parentEventId}:${depth}:${triggerEvent}:${targetTaskId}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function deriveRetryTriggerEventId(rootRunId: string, attempt: number): string {
  const hash = createHash('sha1')
    .update(Buffer.from(AUTOMATION_RETRY_NAMESPACE.replace(/-/g, ''), 'hex'))
    .update(`retry:${rootRunId}:${attempt}`)
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const MUTATING_TIER1_ACTIONS = new Set<ProjectAutomationAction['type']>([
  'set_status',
  'set_column',
  'set_priority',
  'assign_member',
  'add_label',
  'remove_label',
  'set_custom_field',
  'create_subtasks_from_template',
  'move_to_next_cycle',
]);

export interface ProjectAutomationDraftSource {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  projectId: string;
  projectName: string;
  columns: readonly { id: string; name: string; taskStatus: string }[];
  labels: readonly { id: string; name: string }[];
  members: readonly { userId: string; displayName: string }[];
  cycles: readonly { id: string; name: string; status: string }[];
  customFields: readonly { id: string; key: string; name: string; fieldType: string; optionKeys: readonly string[] }[];
  templates: readonly { id: string; name: string }[];
  milestones: readonly { id: string; name: string }[];
  companyGrants: readonly { id: string; label: string }[];
}

export interface ProjectAutomationVySuggestSource {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  actionType: ProjectAutomationVyActionType;
  projectName: string;
  task: {
    id: string;
    taskKey: string | null;
    title: string;
    description: string | null;
    status: string;
    priority: string;
    tainted: boolean;
  } | null;
  comments: readonly { authorName: string; body: string; tainted: boolean }[];
  labels: readonly { id: string; name: string }[];
  shippedTasks: readonly { taskKey: string | null; title: string }[];
  portalFeedback: { id: string; authorName: string; body: string; tainted: true } | null;
  portalLinkId: string | null;
}

interface RuleRow {
  id: string;
  project_id: string;
  name: string;
  description: string | null;
  trigger_event: string;
  trigger_config?: unknown;
  conditions: unknown;
  actions: unknown;
  enabled: boolean;
  ai_drafted: boolean;
  position: number;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RunRow {
  id: string;
  project_id: string;
  rule_id: string;
  task_id: string | null;
  trigger_event_id: string;
  trigger_event: string;
  depth: number;
  status: string;
  detail: unknown;
  error_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ProposalRow {
  id: string;
  project_id: string;
  rule_id: string | null;
  run_id: string | null;
  task_id: string | null;
  milestone_id?: string | null;
  action_type: string;
  title: string | null;
  reason: string | null;
  payload: unknown;
  status: string;
  tainted: boolean;
  decided_by: string | null;
  decided_at: Date | string | null;
  decision_note: string | null;
  expires_at: Date | string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface DispatchTaskState {
  taskId: string;
  projectTaskId: string;
  taskNumber: number | null;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: ProjectTaskPriority;
  issueType: ProjectTaskIssueType;
  columnId: string | null;
  cycleId: string | null;
  milestoneId: string | null;
  parentProjectTaskId: string | null;
  assigneePositionId: string | null;
  assigneeUserId: string | null;
  createdById: string | null;
  legalEntityId: string | null;
  tainted: boolean;
  checkoutRunId: string | null;
  lockExpiresAt: Date | string | null;
  due: Date | string | null;
  labelIds: Set<string>;
}

const ruleNotFound = () => new DomainError('PROJECT_AUTOMATION_RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc tự động');
const proposalNotFound = () =>
  new DomainError('PROJECT_AUTOMATION_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất cần duyệt');
const invalidRule = (message: string) => new DomainError('PROJECT_AUTOMATION_INVALID_RULE', 422, message);
const invalidProposal = (message: string) => new DomainError('PROJECT_AUTOMATION_INVALID_PROPOSAL', 422, message);

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

function asArray<T>(raw: unknown): T[] {
  return Array.isArray(raw) ? (raw as T[]) : [];
}

function normalizeRuleTriggerConfig(
  triggerEvent: string,
  rawConfig: ProjectAutomationTriggerConfig | undefined,
): ProjectAutomationTriggerConfig {
  const problem = projectAutomationTriggerConfigProblem(triggerEvent, rawConfig);
  if (problem) {
    throw invalidRule(
      triggerEvent === 'task.due_soon'
        ? 'Cấu hình số ngày trước hạn chỉ hợp lệ từ 1 đến 7 ngày cho sự kiện sắp đến hạn'
        : triggerEvent === 'custom_field.changed'
          ? 'Cấu hình trường tùy chỉnh chỉ áp dụng cho sự kiện trường tùy chỉnh thay đổi'
          : 'Sự kiện đã chọn không hỗ trợ cấu hình triggerConfig bổ sung',
    );
  }
  if (triggerEvent === 'task.due_soon') {
    const days = rawConfig?.daysBefore ?? PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT;
    return {
      daysBefore: Math.min(PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX, Math.max(PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN, days)),
    };
  }
  if (triggerEvent === 'custom_field.changed') {
    return rawConfig?.fieldId ? { fieldId: rawConfig.fieldId } : {};
  }
  return {};
}

function parseStoredTriggerConfig(triggerEvent: string, raw: unknown): ProjectAutomationTriggerConfig | undefined {
  const obj = asRecord(raw);
  if (triggerEvent === 'task.due_soon') {
    const rawDays = typeof obj.daysBefore === 'number' && Number.isInteger(obj.daysBefore) ? obj.daysBefore : PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT;
    const daysBefore = Math.min(
      PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX,
      Math.max(PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN, rawDays),
    );
    return { daysBefore };
  }
  if (triggerEvent === 'custom_field.changed') {
    if (typeof obj.fieldId === 'string' && PROPOSAL_TASK_UUID_RE.test(obj.fieldId)) {
      return { fieldId: obj.fieldId };
    }
    return undefined;
  }
  return undefined;
}

function toRuleView(row: RuleRow): ProjectAutomationRuleView {
  const triggerConfig = parseStoredTriggerConfig(row.trigger_event, row.trigger_config);
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    triggerEvent: row.trigger_event as ProjectAutomationTriggerEvent,
    ...(triggerConfig ? { triggerConfig } : {}),
    conditions: asArray<ProjectAutomationCondition>(row.conditions),
    actions: asArray<ProjectAutomationAction>(row.actions),
    enabled: Boolean(row.enabled),
    aiDrafted: Boolean(row.ai_drafted),
    position: Number(row.position),
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toRunView(row: RunRow): ProjectAutomationRunView {
  return {
    id: row.id,
    projectId: row.project_id,
    ruleId: row.rule_id,
    taskId: row.task_id,
    triggerEventId: row.trigger_event_id,
    triggerEvent: row.trigger_event as ProjectAutomationTriggerEvent,
    depth: Number(row.depth),
    status: row.status as ProjectAutomationRunStatus,
    detail: asRecord(row.detail),
    errorCode: row.error_code,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toProposalView(row: ProposalRow): ProjectAutomationProposalView {
  return {
    id: row.id,
    projectId: row.project_id,
    ruleId: row.rule_id,
    runId: row.run_id,
    taskId: row.task_id,
    ...(row.milestone_id !== undefined ? { milestoneId: row.milestone_id } : {}),
    actionType: row.action_type as ProjectAutomationProposalActionType,
    title: row.title,
    reason: row.reason,
    payload: asRecord(row.payload),
    status: row.status as ProjectAutomationProposalStatus,
    tainted: true,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? toIso(row.decided_at) : null,
    decisionNote: row.decision_note,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

type VyProposalActionType = 'triage_suggest' | 'summarize_thread' | 'draft_subtasks' | 'draft_release_notes' | 'draft_portal_reply';

function vyActionToProposalType(actionType: ProjectAutomationAction['type']): VyProposalActionType | null {
  switch (actionType) {
    case 'vy_triage_suggest':
      return 'triage_suggest';
    case 'vy_summarize_thread':
      return 'summarize_thread';
    case 'vy_draft_subtasks':
      return 'draft_subtasks';
    case 'vy_draft_release_notes':
      return 'draft_release_notes';
    case 'vy_draft_portal_reply':
      return 'draft_portal_reply';
    default:
      return null;
  }
}

function isPgRuleLimitError(error: unknown): boolean {
  const pg = error as { code?: string; message?: string } | null | undefined;
  return (pg?.code === '22023' || pg?.code === 'P0001') && typeof pg.message === 'string' && pg.message.includes('PROJECT_AUTOMATION_RULE_LIMIT');
}

function isTaskCheckedOut(checkoutRunId: string | null, lockExpiresAt: Date | string | null, now: Date): boolean {
  if (!checkoutRunId || !lockExpiresAt) return false;
  return new Date(lockExpiresAt).getTime() > now.getTime();
}

function assertTriggerSupportedActions(
  triggerEvent: ProjectAutomationTriggerEvent,
  actions: ReadonlyArray<ProjectAutomationAction>,
): void {
  if (
    (triggerEvent === 'task.due_soon' || triggerEvent === 'custom_field.changed') &&
    actions.some((a) => a.type === 'wake_mcp_agent')
  ) {
    throw invalidRule('Sự kiện này chưa hỗ trợ hành động đánh thức agent kết nối ngoài');
  }
}

async function validateRuleReferences(
  ctx: CommandContext,
  project: ProjectRow,
  conditions: readonly ProjectAutomationCondition[],
  actions: readonly ProjectAutomationAction[],
  // Assignees the stored rule already names (an update): kept as they are, so a rule whose assignee lost their position since it was saved can still be renamed or switched off (#7150).
  keptAssignees: ReadonlySet<string> = new Set(),
  triggerConfigFieldId?: string,
  keptArchivedCustomFieldIds: ReadonlySet<string> = new Set(),
): Promise<ProjectAutomationAction[]> {
  const columnIds = new Set<string>();
  const labelIds = new Set<string>();
  const userIds = new Set<string>();
  const templateIds = new Set<string>();
  const customFieldIds = new Set<string>();
  if (triggerConfigFieldId) {
    customFieldIds.add(triggerConfigFieldId);
  }

  for (const cond of conditions) {
    if (cond.field === 'custom_field' && cond.customFieldId) {
      customFieldIds.add(cond.customFieldId);
    }
    if (cond.field === 'column_id' && typeof cond.value === 'string') {
      columnIds.add(cond.value);
    }
    if (cond.field === 'column_id' && Array.isArray(cond.value)) {
      for (const id of cond.value) columnIds.add(id);
    }
    if (cond.field === 'label_id' && typeof cond.value === 'string') {
      labelIds.add(cond.value);
    }
    if (cond.field === 'label_id' && Array.isArray(cond.value)) {
      for (const id of cond.value) labelIds.add(id);
    }
    if (cond.field === 'assignee_user_id' && typeof cond.value === 'string') {
      userIds.add(cond.value);
    }
    if (cond.field === 'assignee_user_id' && Array.isArray(cond.value)) {
      for (const id of cond.value) userIds.add(id);
    }
  }

  for (const action of actions) {
    if (action.type === 'set_column') columnIds.add(action.columnId);
    if (action.type === 'create_task') {
      if (action.columnId) columnIds.add(action.columnId);
      if (action.assignUserId) userIds.add(action.assignUserId);
    }
    if (action.type === 'add_label' || action.type === 'remove_label') labelIds.add(action.labelId);
    if (action.type === 'assign_member' && action.userId) userIds.add(action.userId);
    if (action.type === 'notify_member') {
      if (action.target === 'specific_member') {
        if (!action.userId) {
          throw invalidRule('Hành động thông báo thành viên cụ thể bắt buộc chọn người nhận');
        }
        userIds.add(action.userId);
      } else if (action.userId) {
        userIds.add(action.userId);
      }
    }
    if (action.type === 'create_subtasks_from_template') {
      if (action.templateId) templateIds.add(action.templateId);
      const hasTitles = Array.isArray(action.titles) && action.titles.length > 0;
      if (!action.templateId && !hasTitles) {
        throw invalidRule('Hành động tạo việc con cần chọn mẫu dự án hoặc danh sách tiêu đề');
      }
    }
    if (action.type === 'set_custom_field') customFieldIds.add(action.fieldId);
  }

  if (columnIds.size > 0) {
    const ids = [...columnIds];
    const found = await ctx.trx
      .selectFrom('ludy_projects.project_column')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', ids)
      .execute();
    if (found.length !== ids.length) {
      throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
    }
  }

  if (labelIds.size > 0) {
    await validateProjectLabelIds(ctx.trx, ctx.orgId, project.id, [...labelIds]);
  }

  if (userIds.size > 0) {
    const ids = [...userIds];
    const found = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', 'in', ids)
      .execute();
    if (found.length !== ids.length) {
      throw invalidRule('Thành viên được chọn trong quy tắc không thuộc tổ chức');
    }
  }

  // A `create_task` assignee is a seat, not a person: the task is assigned to the member's position. A member who holds none cannot be named (the run would have nobody to give the task to), and the form says so (#7150).
  for (const action of actions) {
    if (action.type !== 'create_task' || !action.assignUserId || keptAssignees.has(action.assignUserId)) continue;
    if ((await resolvePositionForOrgMember(ctx.trx, ctx.orgId, action.assignUserId, null)) === null) {
      throw invalidRule('Thành viên được giao việc chưa có vị trí trong tổ chức: hãy chọn người khác hoặc để trống');
    }
  }

  if (templateIds.size > 0) {
    const ids = [...templateIds];
    const [projTpls, issueTpls] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', ids)
        .where('is_template', '=', true)
        .where('status', '<>', 'archived')
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_issue_template')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', ids)
        .execute(),
    ]);
    const validIds = new Set([...projTpls.map((t) => t.id), ...issueTpls.map((t) => t.id)]);
    if (ids.some((id) => !validIds.has(id))) {
      throw invalidRule('Mẫu tạo việc con không tồn tại hoặc đã lưu trữ');
    }
  }

  let customFieldsById = new Map<string, ProjectCustomField>();
  if (customFieldIds.size > 0) {
    const fields = await loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, keptArchivedCustomFieldIds.size > 0);
    customFieldsById = new Map(fields.map((f) => [f.id, f]));
    for (const fieldId of customFieldIds) {
      const field = customFieldsById.get(fieldId);
      if (!field || (field.archivedAt !== null && !keptArchivedCustomFieldIds.has(fieldId))) {
        throw invalidRule('Trường tùy chỉnh không tồn tại hoặc đã lưu trữ trong dự án');
      }
    }
  }

  const normalizedActions: ProjectAutomationAction[] = [];
  for (const action of actions) {
    if (action.type === 'emit_webhook') {
      const normalizedUrl = normalizeSafeHttpsAutomationUrl(action.url);
      if (!normalizedUrl) {
        throw invalidRule('URL webhook bắt buộc dùng HTTPS an toàn');
      }
      normalizedActions.push({ type: 'emit_webhook', url: normalizedUrl });
      continue;
    }
    if (action.type === 'post_comms_message') {
      const sanitized = sanitizeAutomationCommsText(action.messageTemplate);
      if (!sanitized || sanitized.length > PROJECT_AUTOMATION_COMMS_MESSAGE_MAX) {
        throw invalidRule('Nội dung tin nhắn tự động không hợp lệ hoặc bị trống sau khi lọc ký tự');
      }
      normalizedActions.push({ type: 'post_comms_message', messageTemplate: sanitized });
      continue;
    }
    if (action.type === 'set_custom_field') {
      const field = customFieldsById.get(action.fieldId);
      if (!field) throw invalidRule('Trường tùy chỉnh không hợp lệ');
      const hasAnyValue =
        action.textValue !== undefined ||
        action.numericValue !== undefined ||
        action.currencyCode !== undefined ||
        action.dateValue !== undefined ||
        action.boolValue !== undefined ||
        action.optionKeys !== undefined;
      validateAndNormalizeCustomFieldWrite(
        field,
        hasAnyValue
          ? {
              textValue: action.textValue ?? null,
              numericValue: action.numericValue ?? null,
              currencyCode: action.currencyCode ?? null,
              dateValue: action.dateValue ?? null,
              boolValue: action.boolValue ?? null,
              optionKeys: action.optionKeys ?? null,
            }
          : null,
      );
    }
    normalizedActions.push(action);
  }
  return normalizedActions;
}

function compareDecimalCondition(actualRaw: string | number | null, expectedRaw: unknown, op: 'eq' | 'neq' | 'gte' | 'lte'): boolean {
  if (actualRaw === null || actualRaw === undefined || actualRaw === '') {
    return op === 'neq';
  }
  if (typeof expectedRaw !== 'string' && typeof expectedRaw !== 'number') return false;
  try {
    const a = new Decimal(actualRaw);
    const b = new Decimal(expectedRaw);
    if (!a.isFinite() || !b.isFinite()) return false;
    switch (op) {
      case 'eq':
        return a.eq(b);
      case 'neq':
        return !a.eq(b);
      case 'gte':
        return a.gte(b);
      case 'lte':
        return a.lte(b);
    }
  } catch {
    return false;
  }
}

const PRIORITY_RANK: Readonly<Record<string, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  urgent: 4,
};

const STATUS_RANK: Readonly<Record<string, number>> = {
  todo: 0,
  in_progress: 1,
  waiting: 2,
  in_review: 3,
  done: 4,
  cancelled: 5,
};

function evaluateScalarCondition(
  actual: string | null,
  op: ProjectAutomationCondition['op'],
  expected: ProjectAutomationCondition['value'],
  options?: { rank?: Readonly<Record<string, number>>; allowOrder?: boolean },
): boolean {
  switch (op) {
    case 'is_set':
      return actual !== null && actual !== '';
    case 'is_empty':
      return actual === null || actual === '';
    case 'eq':
      return actual !== null && expected !== null && expected !== undefined && actual === String(expected);
    case 'neq':
      return actual === null || expected === null || expected === undefined || actual !== String(expected);
    case 'in':
      return actual !== null && Array.isArray(expected) && expected.includes(actual);
    case 'not_in':
      return actual === null || (Array.isArray(expected) && !expected.includes(actual));
    case 'gte':
    case 'lte': {
      if (actual === null || typeof expected !== 'string') return false;
      if (options?.rank) {
        const aRank = options.rank[actual];
        const eRank = options.rank[expected];
        if (aRank === undefined || eRank === undefined) return false;
        return op === 'gte' ? aRank >= eRank : aRank <= eRank;
      }
      if (!options?.allowOrder) return false;
      return op === 'gte' ? actual >= expected : actual <= expected;
    }
  }
}

interface CustomFieldValueRow {
  field_id: string;
  field_type: string;
  text_value: string | null;
  numeric_value: string | null;
  date_value: string | null;
  bool_value: boolean | null;
  option_keys: string[] | null;
}

function evaluateCustomFieldCondition(
  row: CustomFieldValueRow | undefined,
  op: ProjectAutomationCondition['op'],
  expected: ProjectAutomationCondition['value'],
): boolean {
  if (!row) {
    return op === 'is_empty' || op === 'neq' || op === 'not_in';
  }
  if (row.field_type === 'select' || row.field_type === 'multi_select') {
    const keys = row.option_keys ?? [];
    if (op === 'is_set') return keys.length > 0;
    if (op === 'is_empty') return keys.length === 0;
    if (op === 'eq') return typeof expected === 'string' && keys.includes(expected);
    if (op === 'neq') return typeof expected === 'string' ? !keys.includes(expected) : true;
    if (op === 'in') return Array.isArray(expected) && expected.some((k) => keys.includes(k));
    if (op === 'not_in') return Array.isArray(expected) ? !expected.some((k) => keys.includes(k)) : true;
    return false;
  }
  if (row.field_type === 'number' || row.field_type === 'money') {
    if (op === 'is_set') return row.numeric_value !== null;
    if (op === 'is_empty') return row.numeric_value === null;
    if (op === 'eq' || op === 'neq' || op === 'gte' || op === 'lte') {
      return compareDecimalCondition(row.numeric_value, expected, op);
    }
    return false;
  }
  if (row.field_type === 'checkbox') {
    const val = row.bool_value === null ? null : row.bool_value ? 'true' : 'false';
    const exp = typeof expected === 'boolean' ? (expected ? 'true' : 'false') : expected;
    return evaluateScalarCondition(val, op, exp);
  }
  if (row.field_type === 'date') {
    return evaluateScalarCondition(row.date_value, op, expected, { allowOrder: true });
  }
  return evaluateScalarCondition(row.text_value, op, expected);
}

function evaluateRuleConditions(
  conditions: readonly ProjectAutomationCondition[],
  task: DispatchTaskState | null,
  fieldValues: ReadonlyMap<string, CustomFieldValueRow>,
  overdueDays: number | undefined,
  now: Date,
  goalHealth?: ProjectAutomationGoalHealthValue | null,
): boolean {
  if (conditions.length === 0) return true;

  const effectiveOverdueDays =
    overdueDays ??
    (task && task.due !== null ? Math.max(0, Math.floor((now.getTime() - new Date(task.due).getTime()) / DAY_MS)) : null);

  for (const cond of conditions) {
    if (cond.field === 'goal_health') {
      if (!evaluateScalarCondition(goalHealth ?? null, cond.op, cond.value)) return false;
      continue;
    }
    if (!task) return false;
    switch (cond.field) {
      case 'status':
        if (!evaluateScalarCondition(task.status, cond.op, cond.value, { rank: STATUS_RANK })) return false;
        break;
      case 'priority':
        if (!evaluateScalarCondition(task.priority, cond.op, cond.value, { rank: PRIORITY_RANK })) return false;
        break;
      case 'column_id':
        if (!evaluateScalarCondition(task.columnId, cond.op, cond.value)) return false;
        break;
      case 'assignee_user_id':
        if (!evaluateScalarCondition(task.assigneeUserId, cond.op, cond.value)) return false;
        break;
      case 'cycle_id':
        if (!evaluateScalarCondition(task.cycleId, cond.op, cond.value)) return false;
        break;
      case 'milestone_id':
        if (!evaluateScalarCondition(task.milestoneId, cond.op, cond.value)) return false;
        break;
      case 'issue_type':
        if (!evaluateScalarCondition(task.issueType, cond.op, cond.value)) return false;
        break;
      case 'label_id': {
        const labels = task.labelIds;
        if (cond.op === 'is_set' && labels.size === 0) return false;
        if (cond.op === 'is_empty' && labels.size > 0) return false;
        if (cond.op === 'eq' && (typeof cond.value !== 'string' || !labels.has(cond.value))) return false;
        if (cond.op === 'neq' && typeof cond.value === 'string' && labels.has(cond.value)) return false;
        if (cond.op === 'in' && (!Array.isArray(cond.value) || !cond.value.some((id) => labels.has(id)))) return false;
        if (cond.op === 'not_in' && Array.isArray(cond.value) && cond.value.some((id) => labels.has(id))) return false;
        if (cond.op === 'gte' || cond.op === 'lte') return false;
        break;
      }
      case 'overdue_days': {
        if (cond.op === 'is_set') {
          if (effectiveOverdueDays === null) return false;
          break;
        }
        if (cond.op === 'is_empty') {
          if (effectiveOverdueDays !== null) return false;
          break;
        }
        if (cond.op === 'eq' || cond.op === 'neq' || cond.op === 'gte' || cond.op === 'lte') {
          if (!compareDecimalCondition(effectiveOverdueDays, cond.value, cond.op)) return false;
          break;
        }
        return false;
      }
      case 'custom_field': {
        if (!cond.customFieldId) return false;
        if (!evaluateCustomFieldCondition(fieldValues.get(cond.customFieldId), cond.op, cond.value)) return false;
        break;
      }
    }
  }
  return true;
}

async function loadDispatchTaskState(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<DispatchTaskState | null> {
  const row = await trx
    .selectFrom('ludy_projects.project_task as pt')
    .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
    .leftJoin('ludy_kernel.position as pos', (join) =>
      join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
    )
    .select([
      'pt.id as project_task_id',
      'pt.task_id',
      'pt.task_number',
      'pt.priority',
      'pt.issue_type',
      'pt.column_id',
      'pt.cycle_id',
      'pt.milestone_id',
      'pt.parent_project_task_id',
      't.title',
      't.description',
      't.status',
      't.assignee_position_id',
      't.created_by_id',
      't.legal_entity_id',
      't.tainted',
      't.checkout_run_id',
      't.lock_expires_at',
      't.due',
      'pos.holder_user_id as assignee_user_id',
    ])
    .where('pt.org_id', '=', orgId)
    .where('pt.project_id', '=', projectId)
    .where('pt.task_id', '=', taskId)
    .executeTakeFirst();

  if (!row) return null;

  const labelRows = await trx
    .selectFrom('ludy_projects.project_task_label')
    .select('label_id')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('project_task_id', '=', row.project_task_id)
    .execute();

  return {
    taskId: row.task_id,
    projectTaskId: row.project_task_id,
    taskNumber: row.task_number ?? null,
    title: row.title,
    description: row.description,
    status: row.status as TaskStatus,
    priority: row.priority as ProjectTaskPriority,
    issueType: row.issue_type as ProjectTaskIssueType,
    columnId: row.column_id,
    cycleId: row.cycle_id,
    milestoneId: row.milestone_id,
    parentProjectTaskId: row.parent_project_task_id,
    assigneePositionId: row.assignee_position_id,
    assigneeUserId: row.assignee_user_id,
    createdById: row.created_by_id,
    legalEntityId: row.legal_entity_id,
    tainted: Boolean(row.tainted),
    checkoutRunId: row.checkout_run_id,
    lockExpiresAt: row.lock_expires_at,
    due: row.due,
    labelIds: new Set(labelRows.map((l) => l.label_id)),
  };
}

async function loadTaskFieldValuesMap(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskId: string,
): Promise<Map<string, CustomFieldValueRow>> {
  const { rows } = await sql<CustomFieldValueRow>`
    SELECT v.field_id,
           f.field_type,
           v.text_value,
           v.numeric_value::text AS numeric_value,
           pg_catalog.to_char(v.date_value, 'YYYY-MM-DD') AS date_value,
           v.bool_value,
           v.option_keys
      FROM ludy_projects.project_task_field_value v
      JOIN ludy_projects.project_custom_field f
        ON f.org_id = v.org_id
       AND f.project_id = v.project_id
       AND f.id = v.field_id
     WHERE v.org_id = ${orgId}::uuid
       AND v.project_id = ${projectId}::uuid
       AND v.task_id = ${taskId}::uuid
       AND f.archived_at IS NULL`.execute(trx);
  return new Map(rows.map((r) => [r.field_id, r]));
}

async function resolvePositionForOrgMember(
  trx: Trx,
  orgId: string,
  userId: string,
  legalEntityId: string | null,
): Promise<string | null> {
  const positions = await trx
    .selectFrom('ludy_kernel.position')
    .select(['id'])
    .where('org_id', '=', orgId)
    .where('holder_user_id', '=', userId)
    .where('status', '=', 'active')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  for (const pos of positions) {
    if (legalEntityId === null) return pos.id;
    const { rows } = await sql<{ allowed: boolean }>`
      SELECT ludy_kernel.position_reads_legal_entity(${orgId}::uuid, ${pos.id}::uuid, ${legalEntityId}::uuid) AS allowed`.execute(
      trx,
    );
    if (rows[0]?.allowed === true) return pos.id;
  }
  return null;
}

async function createSubtasksInsideDispatch(
  ctx: CommandContext,
  projectId: string,
  parentTask: DispatchTaskState,
  action: Extract<ProjectAutomationAction, { type: 'create_subtasks_from_template' }>,
): Promise<number> {
  if (parentTask.parentProjectTaskId !== null) {
    throw new DomainError('SUB_ISSUE_DEPTH_EXCEEDED', 422, 'Không thể tạo việc con dưới một việc con khác (tối đa 1 cấp)');
  }

  let titles: string[] = [];
  let defaultPriority: ProjectTaskPriority = 'none';
  let defaultIssueType: ProjectTaskIssueType = 'task';
  if (action.templateId) {
    const tpl = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'status', 'template_tasks'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', action.templateId)
      .where('is_template', '=', true)
      .executeTakeFirst();
    if (tpl) {
      if (tpl.status === 'archived') {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu dự án hợp lệ');
      }
      const parsed = z.array(zProjectTemplateTaskItem).safeParse(tpl.template_tasks);
      if (parsed.success) {
        titles = parsed.data.map((t) => t.title.trim()).filter((t) => t.length > 0);
      }
    } else {
      const issueTpl = await ctx.trx
        .selectFrom('ludy_projects.project_issue_template')
        .select(['id', 'name', 'title_prefix', 'issue_type', 'default_priority'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', projectId)
        .where('id', '=', action.templateId)
        .executeTakeFirst();
      if (!issueTpl) {
        throw new DomainError('PROJECT_TEMPLATE_NOT_FOUND', 404, 'Không tìm thấy mẫu tạo việc con hợp lệ');
      }
      const fallbackTitle = (issueTpl.title_prefix ?? issueTpl.name).trim();
      if (fallbackTitle) titles = [fallbackTitle];
      defaultPriority = issueTpl.default_priority as ProjectTaskPriority;
      defaultIssueType = issueTpl.issue_type as ProjectTaskIssueType;
    }
  }
  if (titles.length === 0 && action.titles) {
    titles = action.titles.map((t) => t.trim()).filter((t) => t.length > 0);
  }
  titles = titles.slice(0, PROJECT_AUTOMATION_SUBTASKS_MAX);
  if (titles.length === 0) return 0;

  const existingCountRow = await ctx.trx
    .selectFrom('ludy_projects.project_task')
    .select(({ fn }) => fn.countAll<string>().as('n'))
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', projectId)
    .where('parent_project_task_id', '=', parentTask.projectTaskId)
    .executeTakeFirst();
  const currentCount = Number(existingCountRow?.n ?? 0);
  if (currentCount + titles.length > PROJECT_TASK_SUB_ISSUES_MAX) {
    throw new DomainError('PROJECT_TASK_SUB_ISSUES_MAX', 422, 'Mỗi việc cha tối đa 100 việc con');
  }

  const columns = await loadProjectColumns(ctx.trx, ctx.orgId, projectId, false);
  const todoColumnId = columns.length > 0 ? resolveTaskColumnId(columns, null, 'todo') : null;
  const allocatedNumbers = await allocateProjectTaskNumbers(ctx.trx, ctx.orgId, projectId, titles.length, ctx.now);

  for (let i = 0; i < titles.length; i += 1) {
    const title = titles[i] as string;
    const insertedKernel = await ctx.trx
      .insertInto('ludy_kernel.task')
      .values({
        org_id: ctx.orgId,
        title,
        description: null,
        kind: 'general',
        assignee_position_id: null,
        parent_task_id: null,
        source: 'event',
        source_ref: JSON.stringify({ type: 'projects.automation_rule' }),
        created_by_type: 'system',
        created_by_id: null,
        created_by_run: null,
        status: 'todo',
        legal_entity_id: parentTask.legalEntityId,
        tainted: parentTask.tainted,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await ctx.trx
      .insertInto('ludy_projects.project_task')
      .values({
        org_id: ctx.orgId,
        project_id: projectId,
        task_id: insertedKernel.id,
        task_number: allocatedNumbers[i] ?? null,
        column_id: todoColumnId,
        priority: defaultPriority,
        issue_type: defaultIssueType,
        milestone_id: parentTask.milestoneId,
        parent_project_task_id: parentTask.projectTaskId,
        added_by: null,
        created_at: ctx.now,
      })
      .execute();
  }
  return titles.length;
}

// The task a `create_task` action makes (#7090): a new human-free task in the rule's project, with the title, priority, column and assignee the rule holds and nothing from the event that started it.
// It is made in the same transaction as the run row, so a rule that fails leaves no task, and the run's idempotency key (rule, event) means one task per event.
async function createRuleTaskInsideDispatch(
  ctx: CommandContext,
  projectId: string,
  action: Extract<ProjectAutomationAction, { type: 'create_task' }>,
): Promise<{ taskId: string; assigneeDropped: boolean }> {
  const columns = await loadProjectColumns(ctx.trx, ctx.orgId, projectId, false);
  let status: TaskStatus = 'todo';
  let columnId: string | null = null;
  if (action.columnId) {
    const found = columns.find((c) => c.id === action.columnId);
    if (!found) throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
    columnId = found.id;
    status = found.taskStatus as TaskStatus;
  } else if (columns.length > 0) {
    columnId = resolveTaskColumnId(columns, null, 'todo');
  }
  // The assignee may have lost their position since the rule was saved (or never had one, for a rule saved before the save-time check): the task is still made, unassigned, and the run says so, instead of the whole run
  // failing with nothing made (#7150).
  let assigneePositionId: string | null = null;
  let assigneeDropped = false;
  if (action.assignUserId) {
    assigneePositionId = await resolvePositionForOrgMember(ctx.trx, ctx.orgId, action.assignUserId, null);
    assigneeDropped = assigneePositionId === null;
  }
  const [taskNumber] = await allocateProjectTaskNumbers(ctx.trx, ctx.orgId, projectId, 1, ctx.now);
  const insertedKernel = await ctx.trx
    .insertInto('ludy_kernel.task')
    .values({
      org_id: ctx.orgId,
      title: action.title,
      description: null,
      kind: 'general',
      assignee_position_id: assigneePositionId,
      parent_task_id: null,
      source: 'event',
      source_ref: JSON.stringify({ type: 'projects.automation_rule' }),
      created_by_type: 'system',
      created_by_id: null,
      created_by_run: null,
      status,
      legal_entity_id: null,
      tainted: false,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  await ctx.trx
    .insertInto('ludy_projects.project_task')
    .values({
      org_id: ctx.orgId,
      project_id: projectId,
      task_id: insertedKernel.id,
      task_number: taskNumber ?? null,
      column_id: columnId,
      priority: action.priority ?? 'none',
      issue_type: 'task',
      milestone_id: null,
      parent_project_task_id: null,
      added_by: null,
      created_at: ctx.now,
    })
    .execute();
  return { taskId: insertedKernel.id, assigneeDropped };
}

async function applyStatusTransitionInsideDispatch(
  ctx: CommandContext,
  projectId: string,
  task: DispatchTaskState,
  targetStatus: TaskStatus,
  explicitColumnId: string | null,
): Promise<boolean> {
  const columns = await loadProjectColumns(ctx.trx, ctx.orgId, projectId, false);
  let nextColumnId = task.columnId;
  if (explicitColumnId !== null) {
    const found = columns.find((c) => c.id === explicitColumnId);
    if (!found) {
      throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
    }
    nextColumnId = found.id;
  } else if (targetStatus !== 'cancelled') {
    nextColumnId = columns.length > 0 ? resolveTaskColumnId(columns, null, targetStatus) : null;
  }

  let statusChanged = false;
  if (task.status !== targetStatus) {
    statusChanged = true;
    if (targetStatus === 'cancelled') {
      await ctx.trx
        .updateTable('ludy_kernel.task')
        .set({
          status: 'cancelled',
          updated_at: ctx.now,
          revision: sql<number>`revision + 1`,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', task.taskId)
        .executeTakeFirst();
      await ctx.emit('kernel.task.status_changed', {
        taskId: task.taskId,
        from: task.status,
        to: 'cancelled',
        sourceAutomation: true,
      });
    } else {
      await ctx.run('kernel.task.sync_external_status', { id: task.taskId, status: targetStatus });
    }
    task.status = targetStatus;
  }

  if (nextColumnId !== task.columnId) {
    await ctx.trx
      .updateTable('ludy_projects.project_task')
      .set({ column_id: nextColumnId })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('task_id', '=', task.taskId)
      .executeTakeFirst();
    task.columnId = nextColumnId;
  }

  return statusChanged;
}

export const projectAutomationRulesList = defineQuery({
  name: 'projects.automation.rule.list',
  input: zProjectAutomationRulesListInput,
  access: READERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const rows = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_rule')
      .select([
        'id',
        'project_id',
        'name',
        'description',
        'trigger_event',
        'trigger_config',
        'conditions',
        'actions',
        'enabled',
        'ai_drafted',
        'position',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('position', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()) as RuleRow[];

    const healthByRuleId = new Map<
      string,
      { lastRunAt: string | null; lastRunStatus: ProjectAutomationRunStatus | null; recentFailedCount: number }
    >();
    const visibleHealthRuleIds = isManager
      ? rows.map((r) => r.id)
      : rows.filter((r) => r.trigger_event !== 'budget.threshold_crossed').map((r) => r.id);
    if (visibleHealthRuleIds.length > 0) {
      const ruleIds = visibleHealthRuleIds;
      const sevenDaysAgo = new Date(Date.now() - 7 * DAY_MS);
      const { rows: healthRows } = await sql<{
        rule_id: string;
        last_run_at: Date | string | null;
        last_run_status: string | null;
        recent_failed_count: number;
      }>`
        WITH latest AS (
          SELECT DISTINCT ON (rule_id)
                 rule_id,
                 created_at AS last_run_at,
                 status AS last_run_status
            FROM ludy_projects.project_automation_run
           WHERE org_id = ${ctx.orgId}::uuid
             AND project_id = ${project.id}::uuid
             AND rule_id = ANY(${ruleIds}::uuid[])
             AND (${isManager} OR trigger_event <> 'budget.threshold_crossed')
           ORDER BY rule_id, created_at DESC, id DESC
        ),
        failed_counts AS (
          SELECT rule_id,
                 pg_catalog.count(*)::int AS recent_failed_count
            FROM ludy_projects.project_automation_run
           WHERE org_id = ${ctx.orgId}::uuid
             AND project_id = ${project.id}::uuid
             AND rule_id = ANY(${ruleIds}::uuid[])
             AND (${isManager} OR trigger_event <> 'budget.threshold_crossed')
             AND status = 'failed'
             AND created_at >= ${sevenDaysAgo}::timestamptz
           GROUP BY rule_id
        )
        SELECT l.rule_id,
               l.last_run_at,
               l.last_run_status,
               coalesce(f.recent_failed_count, 0)::int AS recent_failed_count
          FROM latest l
          LEFT JOIN failed_counts f ON f.rule_id = l.rule_id`.execute(ctx.trx);

      for (const h of healthRows) {
        healthByRuleId.set(h.rule_id, {
          lastRunAt: h.last_run_at ? toIso(h.last_run_at) : null,
          lastRunStatus: (h.last_run_status as ProjectAutomationRunStatus | null) ?? null,
          recentFailedCount: Number(h.recent_failed_count ?? 0),
        });
      }
    }

    const rules = rows.map((row) => {
      const maskCostTelemetry = !isManager && row.trigger_event === 'budget.threshold_crossed';
      const health = maskCostTelemetry ? undefined : healthByRuleId.get(row.id);
      return {
        ...toRuleView(row),
        lastRunAt: health?.lastRunAt ?? null,
        lastRunStatus: health?.lastRunStatus ?? null,
        recentFailedCount: health?.recentFailedCount ?? 0,
      };
    });
    return {
      projectId: project.id,
      enabledCount: rules.filter((r) => r.enabled).length,
      maxRules: PROJECT_AUTOMATION_RULES_ENABLED_MAX,
      rules,
    };
  },
});

export const projectAutomationRuleCreate = defineCommand({
  name: 'projects.automation.rule.create',
  input: zProjectAutomationRuleCreateFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_automation_rule', [
      'org_id',
      'project_id',
      'name',
      'description',
      'trigger_event',
      'trigger_config',
      'conditions',
      'actions',
      'enabled',
      'ai_drafted',
      'position',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ rule: ProjectAutomationRuleView }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const meetingProblem = projectAutomationMeetingRuleProblem(input.triggerEvent, input.conditions, input.actions);
    if (meetingProblem) throw invalidRule('Quy tắc bắt đầu từ cuộc họp không có điều kiện và chỉ chạy: tạo việc, thông báo, webhook hoặc đánh thức agent');
    const projectLevelProblem = projectAutomationProjectLevelRuleProblem(input.triggerEvent, input.conditions, input.actions);
    if (projectLevelProblem) {
      throw invalidRule(
        'Quy tắc cấp dự án (mục tiêu, chu kỳ, cột mốc, ngân sách) chỉ chạy hành động cấp dự án (tạo việc, thông báo, webhook hoặc đánh thức agent) và chỉ hỗ trợ điều kiện trạng thái mục tiêu trên sự kiện mục tiêu',
      );
    }

    assertTriggerSupportedActions(input.triggerEvent, input.actions);
    const triggerConfig = normalizeRuleTriggerConfig(input.triggerEvent, input.triggerConfig);
    const normalizedActions = await validateRuleReferences(
      ctx,
      project,
      input.conditions,
      input.actions,
      new Set(),
      triggerConfig.fieldId,
    );

    if (input.enabled) {
      const countRow = await ctx.trx
        .selectFrom('ludy_projects.project_automation_rule')
        .select(sql<string>`pg_catalog.count(*)::text`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('enabled', '=', true)
        .executeTakeFirst();
      if (Number(countRow?.n ?? 0) >= PROJECT_AUTOMATION_RULES_ENABLED_MAX) {
        throw new DomainError(
          'PROJECT_AUTOMATION_RULE_LIMIT',
          422,
          `Mỗi dự án tối đa ${PROJECT_AUTOMATION_RULES_ENABLED_MAX} quy tắc tự động đang bật`,
        );
      }
    }

    const description = input.description !== undefined && input.description !== null && input.description.length > 0 ? input.description : null;
    const position = input.position ?? 0;

    let inserted: RuleRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_automation_rule')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          name: input.name,
          description,
          trigger_event: input.triggerEvent,
          trigger_config: JSON.stringify(triggerConfig),
          conditions: JSON.stringify(input.conditions),
          actions: JSON.stringify(normalizedActions),
          enabled: input.enabled,
          ai_drafted: input.aiDrafted,
          position,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'project_id',
          'name',
          'description',
          'trigger_event',
          'trigger_config',
          'conditions',
          'actions',
          'enabled',
          'ai_drafted',
          'position',
          'created_by',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as RuleRow;
    } catch (error) {
      if (isPgRuleLimitError(error)) {
        throw new DomainError(
          'PROJECT_AUTOMATION_RULE_LIMIT',
          422,
          `Mỗi dự án tối đa ${PROJECT_AUTOMATION_RULES_ENABLED_MAX} quy tắc tự động đang bật`,
        );
      }
      throw error;
    }

    const rule = toRuleView(inserted);
    const triggerEvent = rule.triggerEvent;
    const enabled = rule.enabled;
    const aiDrafted = rule.aiDrafted;
    ctx.audit({
      projectId: project.id,
      ruleId: rule.id,
      name: auditValue(AUTOMATION_RULE, 'name', rule.name),
      ...(rule.description !== null ? { description: auditValue(AUTOMATION_RULE, 'description', rule.description) } : {}),
      triggerEvent,
      enabled,
      aiDrafted,
    });
    await ctx.emit('projects.automation.rule.created', {
      projectId: project.id,
      ruleId: rule.id,
      triggerEvent,
    });
    await ctx.activity('projects.project', project.id, 'projects.automation.rule.created', 'Tạo quy tắc tự động mới');

    return { rule };
  },
});

export const projectAutomationRuleUpdate = defineCommand({
  name: 'projects.automation.rule.update',
  input: zProjectAutomationRuleUpdateFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_automation_rule', [
      'name',
      'description',
      'trigger_event',
      'trigger_config',
      'conditions',
      'actions',
      'enabled',
      'position',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ rule: ProjectAutomationRuleView }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_rule')
      .select([
        'id',
        'project_id',
        'name',
        'description',
        'trigger_event',
        'trigger_config',
        'conditions',
        'actions',
        'enabled',
        'ai_drafted',
        'position',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.ruleId)
      .forUpdate()
      .executeTakeFirst()) as RuleRow | undefined;

    if (!existing) throw ruleNotFound();

    const nextTriggerEvent = (input.triggerEvent ?? existing.trigger_event) as ProjectAutomationTriggerEvent;
    const storedConfig = parseStoredTriggerConfig(existing.trigger_event, existing.trigger_config);
    const rawTriggerConfig =
      input.triggerConfig !== undefined
        ? input.triggerConfig
        : nextTriggerEvent !== existing.trigger_event
          ? undefined
          : storedConfig;
    const nextTriggerConfig = normalizeRuleTriggerConfig(nextTriggerEvent, rawTriggerConfig);
    const nextConditions = input.conditions ?? asArray<ProjectAutomationCondition>(existing.conditions);
    const nextActionsRaw = input.actions ?? asArray<ProjectAutomationAction>(existing.actions);
    const nextMeetingProblem = projectAutomationMeetingRuleProblem(nextTriggerEvent, nextConditions, nextActionsRaw);
    if (nextMeetingProblem) throw invalidRule('Quy tắc bắt đầu từ cuộc họp không có điều kiện và chỉ chạy: tạo việc, thông báo, webhook hoặc đánh thức agent');
    const nextProjectLevelProblem = projectAutomationProjectLevelRuleProblem(
      nextTriggerEvent,
      nextConditions,
      nextActionsRaw,
    );
    if (nextProjectLevelProblem) {
      throw invalidRule(
        'Quy tắc cấp dự án (mục tiêu, chu kỳ, cột mốc, ngân sách) chỉ chạy hành động cấp dự án (tạo việc, thông báo, webhook hoặc đánh thức agent) và chỉ hỗ trợ điều kiện trạng thái mục tiêu trên sự kiện mục tiêu',
      );
    }
    assertTriggerSupportedActions(nextTriggerEvent, nextActionsRaw);
    const nextEnabled = input.enabled !== undefined ? input.enabled : Boolean(existing.enabled);
    const isReEnabling = nextEnabled && !existing.enabled;
    const keptArchivedCustomFieldIds = new Set<string>();
    if (
      storedConfig?.fieldId &&
      nextTriggerEvent === existing.trigger_event &&
      nextTriggerConfig.fieldId === storedConfig.fieldId &&
      (!nextEnabled || !isReEnabling)
    ) {
      keptArchivedCustomFieldIds.add(storedConfig.fieldId);
    }
    const keptAssignees = new Set(
      asArray<ProjectAutomationAction>(existing.actions).flatMap((a) => (a.type === 'create_task' && a.assignUserId ? [a.assignUserId] : [])),
    );
    const nextActions = await validateRuleReferences(
      ctx,
      project,
      nextConditions,
      nextActionsRaw,
      keptAssignees,
      nextTriggerConfig.fieldId,
      keptArchivedCustomFieldIds,
    );

    if (nextEnabled && !existing.enabled) {
      const countRow = await ctx.trx
        .selectFrom('ludy_projects.project_automation_rule')
        .select(sql<string>`pg_catalog.count(*)::text`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('enabled', '=', true)
        .executeTakeFirst();
      if (Number(countRow?.n ?? 0) >= PROJECT_AUTOMATION_RULES_ENABLED_MAX) {
        throw new DomainError(
          'PROJECT_AUTOMATION_RULE_LIMIT',
          422,
          `Mỗi dự án tối đa ${PROJECT_AUTOMATION_RULES_ENABLED_MAX} quy tắc tự động đang bật`,
        );
      }
    }

    const nextDescription =
      input.description !== undefined
        ? input.description !== null && input.description.length > 0
          ? input.description
          : null
        : existing.description;

    let updated: RuleRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_automation_rule')
        .set({
          name: input.name ?? existing.name,
          description: nextDescription,
          trigger_event: nextTriggerEvent,
          trigger_config: JSON.stringify(nextTriggerConfig),
          conditions: JSON.stringify(nextConditions),
          actions: JSON.stringify(nextActions),
          enabled: nextEnabled,
          position: input.position ?? existing.position,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'project_id',
          'name',
          'description',
          'trigger_event',
          'trigger_config',
          'conditions',
          'actions',
          'enabled',
          'ai_drafted',
          'position',
          'created_by',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as RuleRow;
    } catch (error) {
      if (isPgRuleLimitError(error)) {
        throw new DomainError(
          'PROJECT_AUTOMATION_RULE_LIMIT',
          422,
          `Mỗi dự án tối đa ${PROJECT_AUTOMATION_RULES_ENABLED_MAX} quy tắc tự động đang bật`,
        );
      }
      throw error;
    }

    const rule = toRuleView(updated);
    const triggerEvent = rule.triggerEvent;
    const enabled = rule.enabled;
    ctx.audit({
      projectId: project.id,
      ruleId: rule.id,
      name: auditValue(AUTOMATION_RULE, 'name', rule.name),
      ...(rule.description !== null ? { description: auditValue(AUTOMATION_RULE, 'description', rule.description) } : {}),
      triggerEvent,
      enabled,
    });
    await ctx.emit('projects.automation.rule.updated', {
      projectId: project.id,
      ruleId: rule.id,
      triggerEvent,
      enabled,
    });

    return { rule };
  },
});

export const projectAutomationRuleDelete = defineCommand({
  name: 'projects.automation.rule.delete',
  input: zProjectAutomationRuleDeleteFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_automation_rule', ['id'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, userId);

    const removed = await ctx.trx
      .deleteFrom('ludy_projects.project_automation_rule')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.ruleId)
      .returning('id')
      .executeTakeFirst();

    const deleted = removed !== undefined;
    ctx.audit({
      projectId: project.id,
      ruleId: input.ruleId,
      deleted,
    });
    if (deleted) {
      await ctx.emit('projects.automation.rule.deleted', {
        projectId: project.id,
        ruleId: input.ruleId,
      });
      await ctx.activity('projects.project', project.id, 'projects.automation.rule.deleted', 'Xóa quy tắc tự động');
    }

    return { deleted };
  },
});

export const projectAutomationRunsList = defineQuery({
  name: 'projects.automation.runs.list',
  input: zProjectAutomationRunsListInput,
  access: READERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const limit = input.limit ?? PROJECT_AUTOMATION_RUNS_LIST_DEFAULT;

    let q = ctx.trx
      .selectFrom('ludy_projects.project_automation_run')
      .select([
        'id',
        'project_id',
        'rule_id',
        'task_id',
        'trigger_event_id',
        'trigger_event',
        'depth',
        'status',
        'detail',
        'error_code',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (!isManager) {
      q = q.where('trigger_event', '!=', 'budget.threshold_crossed');
    }

    if (input.ruleId) {
      q = q.where('rule_id', '=', input.ruleId);
    }
    if (input.status) {
      q = q.where('status', '=', input.status);
    }

    const rows = (await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()) as RunRow[];
    if (rows.length === 0) {
      return {
        projectId: project.id,
        runs: [],
      };
    }

    const ruleIds = [...new Set(rows.map((row) => row.rule_id))];
    const taskIds = [...new Set(rows.map((row) => row.task_id).filter((id): id is string => id !== null))];

    const [ruleRows, taskRows, bindingRow] = await Promise.all([
      ruleIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_automation_rule')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', ruleIds)
            .execute()
        : Promise.resolve([]),
      taskIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_task as pt')
            .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
            .select(['pt.task_id', 'pt.task_number', 't.title'])
            .where('pt.org_id', '=', ctx.orgId)
            .where('pt.project_id', '=', project.id)
            .where('pt.task_id', 'in', taskIds)
            .execute()
        : Promise.resolve([]),
      taskIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.github_project_binding')
            .select(['github_enabled', 'task_key_prefix'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const taskKeyPrefix = bindingRow?.github_enabled ? bindingRow.task_key_prefix : null;
    const ruleNameById = new Map(ruleRows.map((r) => [r.id, r.name]));
    const taskInfoById = new Map(
      taskRows.map((t) => [
        t.task_id,
        {
          taskKey: formatProjectTaskKey(taskKeyPrefix, t.task_number),
          taskTitle: t.title,
        },
      ]),
    );

    return {
      projectId: project.id,
      runs: rows.map((row) => {
        const taskInfo = row.task_id ? taskInfoById.get(row.task_id) : undefined;
        return {
          ...toRunView(row),
          ruleName: ruleNameById.get(row.rule_id) ?? null,
          taskKey: taskInfo?.taskKey ?? null,
          taskTitle: taskInfo?.taskTitle ?? null,
        };
      }),
    };
  },
});

const PROPOSAL_TASK_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveProposalTaskId(row: Pick<ProposalRow, 'task_id' | 'payload'>): string | null {
  if (row.task_id) return row.task_id;
  const payload = asRecord(row.payload);
  return typeof payload.taskId === 'string' && PROPOSAL_TASK_UUID_RE.test(payload.taskId) ? payload.taskId : null;
}

export const projectAutomationProposalsList = defineQuery({
  name: 'projects.automation.proposal.list',
  input: zProjectAutomationProposalsListInput,
  access: READERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const isManager = canManageProject(ctx.role, userId, project.owner_user_id);
    const limit = input.limit ?? PROJECT_AUTOMATION_PROPOSALS_LIST_DEFAULT;

    let q = ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (!isManager) {
      q = q
        .where('action_type', '<>', 'create_milestone_invoice_draft')
        .where(
          sql<boolean>`NOT EXISTS (
            SELECT 1
              FROM ludy_projects.project_automation_run r
             WHERE r.org_id = project_automation_proposal.org_id
               AND r.id = project_automation_proposal.run_id
               AND r.trigger_event = 'budget.threshold_crossed'
          )`,
        )
        .where(
          sql<boolean>`NOT EXISTS (
            SELECT 1
              FROM ludy_projects.project_automation_rule ar
             WHERE ar.org_id = project_automation_proposal.org_id
               AND ar.id = project_automation_proposal.rule_id
               AND ar.trigger_event = 'budget.threshold_crossed'
          )`,
        );
    }

    if (input.proposalId) {
      q = q.where('id', '=', input.proposalId);
    }
    if (input.status) {
      q = q.where('status', '=', input.status);
    }
    if (input.taskId) {
      q = q.where('task_id', '=', input.taskId);
    }
    if (input.milestoneId) {
      q = q.where('milestone_id', '=', input.milestoneId);
    }

    const rows = (await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(limit).execute()) as ProposalRow[];
    if (rows.length === 0) {
      return {
        projectId: project.id,
        proposals: [],
      };
    }

    const ruleIds = [...new Set(rows.map((row) => row.rule_id).filter((id): id is string => id !== null))];
    const taskIds = [...new Set(rows.map(resolveProposalTaskId).filter((id): id is string => id !== null))];

    const [ruleRows, taskRows, bindingRow] = await Promise.all([
      ruleIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_automation_rule')
            .select(['id', 'name'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', 'in', ruleIds)
            .execute()
        : Promise.resolve([]),
      taskIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.project_task as pt')
            .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
            .select(['pt.task_id', 'pt.task_number', 't.title'])
            .where('pt.org_id', '=', ctx.orgId)
            .where('pt.project_id', '=', project.id)
            .where('pt.task_id', 'in', taskIds)
            .execute()
        : Promise.resolve([]),
      taskIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_projects.github_project_binding')
            .select(['github_enabled', 'task_key_prefix'])
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .executeTakeFirst()
        : Promise.resolve(undefined),
    ]);

    const taskKeyPrefix = bindingRow?.github_enabled ? bindingRow.task_key_prefix : null;
    const ruleNameById = new Map(ruleRows.map((r) => [r.id, r.name]));
    const taskInfoById = new Map(
      taskRows.map((t) => [
        t.task_id,
        {
          taskKey: formatProjectTaskKey(taskKeyPrefix, t.task_number),
          taskTitle: t.title,
        },
      ]),
    );

    return {
      projectId: project.id,
      proposals: rows.map((row) => {
        const effectiveTaskId = resolveProposalTaskId(row);
        const taskInfo = effectiveTaskId ? taskInfoById.get(effectiveTaskId) : undefined;
        return {
          ...toProposalView(row),
          ruleName: row.rule_id ? (ruleNameById.get(row.rule_id) ?? null) : null,
          taskKey: taskInfo?.taskKey ?? null,
          taskTitle: taskInfo?.taskTitle ?? null,
        };
      }),
    };
  },
});

export const projectAutomationProposalCreate = defineCommand({
  name: 'projects.automation.proposal.create',
  input: zProjectAutomationProposalCreateFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_automation_proposal', [
      'org_id',
      'project_id',
      'rule_id',
      'run_id',
      'task_id',
      'milestone_id',
      'action_type',
      'title',
      'reason',
      'payload',
      'status',
      'tainted',
      'expires_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ proposal: ProjectAutomationProposalView }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    if (input.taskId) {
      const visibleTask = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
        .select('pt.task_id')
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('pt.task_id', '=', input.taskId)
        .executeTakeFirst();
      if (!visibleTask) throw taskNotFound();
    }

    if (input.actionType === 'create_milestone_invoice_draft') {
      assertCanManage(ctx, project, userId);
      if (!input.milestoneId) {
        throw invalidProposal('Đề xuất tạo hóa đơn nháp cột mốc bắt buộc phải gắn cột mốc');
      }
    }

    if (input.milestoneId) {
      await validateProjectMilestone(ctx.trx, ctx.orgId, project.id, input.milestoneId, false);
    }

    const title = input.title !== undefined && input.title !== null && input.title.length > 0 ? input.title : null;
    const reason = input.reason !== undefined && input.reason !== null && input.reason.length > 0 ? input.reason : null;

    const inserted = (await ctx.trx
      .insertInto('ludy_projects.project_automation_proposal')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        rule_id: input.ruleId ?? null,
        run_id: input.runId ?? null,
        task_id: input.taskId ?? null,
        milestone_id: input.milestoneId ?? null,
        action_type: input.actionType,
        title,
        reason,
        payload: JSON.stringify(input.payload),
        status: 'pending',
        tainted: true,
        expires_at: input.expiresAt ? new Date(input.expiresAt) : null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        const pg = error as { code?: string; constraint?: string } | null | undefined;
        if (pg?.code === '23505' && pg.constraint === 'project_automation_proposal_milestone_invoice_uq') {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Cột mốc này đã có đề xuất tạo hóa đơn nháp đang chờ duyệt hoặc đã duyệt',
          );
        }
        throw error;
      })) as ProposalRow;

    const proposal = toProposalView(inserted);
    const actionType = proposal.actionType;
    ctx.audit({
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
      tainted: true,
      ...(proposal.title !== null ? { title: auditValue(AUTOMATION_PROPOSAL, 'title', proposal.title) } : {}),
      ...(proposal.reason !== null ? { reason: auditValue(AUTOMATION_PROPOSAL, 'reason', proposal.reason) } : {}),
    });
    await ctx.emit('projects.automation.proposal.created', {
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
    });

    return { proposal };
  },
});

const zApprovePortalReplyPayload = z.strictObject({
  feedbackId: z.string().uuid(),
  replyBody: z.string().trim().min(1).max(PROJECT_AUTOMATION_PORTAL_REPLY_MAX),
});

const zApproveDueDatePayload = z.strictObject({
  taskId: z.string().uuid().optional(),
  due: z.string().datetime({ offset: true }).nullable(),
  startOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const zApproveBulkEditPayload = z.object({
  taskIds: z.array(z.string().uuid()).min(1).max(50),
  columnId: z.string().uuid().optional(),
  priority: zProjectTaskPriority.optional(),
  issueType: zProjectTaskIssueType.optional(),
  milestoneId: z.string().uuid().nullable().optional(),
  cycleId: z.string().uuid().nullable().optional(),
  assigneePositionId: z.string().uuid().nullable().optional(),
  addLabelIds: z.array(z.string().uuid()).max(10).optional(),
  removeLabelIds: z.array(z.string().uuid()).max(10).optional(),
});

const zApproveSubtasksPayload = z.strictObject({
  taskId: z.string().uuid().optional(),
  subtaskTitles: z.array(z.string().trim().min(1).max(200)).min(1).max(PROJECT_AUTOMATION_SUBTASKS_MAX),
});

const zApproveTriagePayload = z.strictObject({
  triageItemId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
  priority: zProjectTaskPriority.nullable().optional(),
  issueType: zProjectTaskIssueType.nullable().optional(),
  labelIds: z.array(z.string().uuid()).max(PROJECT_TASK_LABELS_MAX).optional(),
});

const zApproveDraftUpdatePayload = z.strictObject({
  portalLinkId: z.string().uuid().optional(),
  title: z.string().trim().min(1).max(200).optional(),
  bodyMd: z.string().trim().min(1).max(16000).optional(),
  feedbackId: z.string().uuid().optional(),
  replyBody: z.string().trim().min(1).max(PROJECT_AUTOMATION_PORTAL_REPLY_MAX).optional(),
});

const zApproveSummarizeThreadPayload = z.strictObject({
  taskId: z.string().uuid().optional(),
  summaryText: z.string().trim().min(1).max(10000),
});

const zApproveMilestoneInvoiceDraftPayload = z.object({
  milestoneId: z.string().uuid().optional(),
  vatRate: zProjectMilestoneVatRate.optional(),
  createPaymentIntent: z.boolean().default(false),
  clientPartyId: z.string().uuid().nullable().optional(),
  acceptanceCertificateCode: z.string().trim().max(64).nullable().optional(),
  invoiceRef: z.string().trim().max(PROJECT_MILESTONE_INVOICE_REF_MAX).nullable().optional(),
});

function validateDraftProposalPayload(
  actionType: ProjectAutomationProposalActionType,
  rawPayload: Record<string, unknown>,
): Record<string, unknown> {
  if (rawPayload.needsVyGeneration === true) {
    throw invalidProposal('Bản nháp đề xuất không được giữ trạng thái chờ @Vy soạn');
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawPayload)) {
    if (key === 'needsVyGeneration' || key === 'triggerEvent' || value === undefined) continue;
    cleaned[key] = value;
  }

  let validated: Record<string, unknown>;
  switch (actionType) {
    case 'send_portal_reply': {
      const parsed = zApprovePortalReplyPayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Thiếu thông tin phản hồi cổng khách hàng để gửi');
      validated = parsed.data;
      break;
    }
    case 'change_committed_due_date': {
      const parsed = zApproveDueDatePayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Thiếu thông tin ngày hạn công việc');
      validated = parsed.data;
      break;
    }
    case 'bulk_edit': {
      const parsed = zApproveBulkEditPayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Dữ liệu chỉnh sửa hàng loạt không hợp lệ');
      validated = parsed.data;
      break;
    }
    case 'draft_subtasks': {
      const parsed = zApproveSubtasksPayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Thiếu danh sách việc con hợp lệ cho đề xuất');
      validated = parsed.data;
      break;
    }
    case 'triage_suggest': {
      const parsed = zApproveTriagePayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Dữ liệu phân loại công việc không hợp lệ');
      const hasChange =
        Boolean(parsed.data.triageItemId) ||
        parsed.data.priority !== undefined ||
        parsed.data.issueType !== undefined ||
        (parsed.data.labelIds !== undefined && parsed.data.labelIds.length > 0);
      if (!hasChange) {
        throw invalidProposal('Cần chọn ít nhất một thuộc tính phân loại công việc');
      }
      validated = parsed.data;
      break;
    }
    case 'draft_portal_reply': {
      const parsed = zApproveDraftUpdatePayload.safeParse(cleaned);
      if (!parsed.success || (!parsed.data.replyBody && !(parsed.data.title && parsed.data.bodyMd))) {
        throw invalidProposal('Thiếu nội dung phản hồi cổng khách hàng hoặc bản nháp cập nhật');
      }
      validated = parsed.data;
      break;
    }
    case 'draft_release_notes': {
      const parsed = zApproveDraftUpdatePayload.safeParse(cleaned);
      if (!parsed.success || !parsed.data.title || !parsed.data.bodyMd) {
        throw invalidProposal('Thiếu tiêu đề hoặc nội dung ghi chú phát hành');
      }
      validated = parsed.data;
      break;
    }
    case 'summarize_thread': {
      const parsed = zApproveSummarizeThreadPayload.safeParse(cleaned);
      if (!parsed.success) throw invalidProposal('Thiếu nội dung tóm tắt trao đổi');
      validated = parsed.data;
      break;
    }
    case 'create_milestone_invoice_draft': {
      throw invalidProposal('Đề xuất nháp hóa đơn cột mốc không hỗ trợ chỉnh sửa thủ công tại đây');
    }
  }

  if (automationUtf8Bytes(JSON.stringify(validated)) > 16384) {
    throw invalidProposal('Dữ liệu đề xuất vượt quá giới hạn 16KB');
  }
  return validated;
}

export const projectAutomationProposalUpdateDraft = defineCommand({
  name: 'projects.automation.proposal.update_draft',
  input: zProjectAutomationProposalUpdateDraftFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_automation_proposal', [
      'title',
      'reason',
      'payload',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ proposal: ProjectAutomationProposalView }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proposalId)
      .forUpdate()
      .executeTakeFirst()) as ProposalRow | undefined;

    if (!existing) throw proposalNotFound();
    if (existing.action_type === 'create_milestone_invoice_draft') {
      assertCanManage(ctx, project, userId);
    }
    if (existing.status !== 'pending') {
      throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
    }
    if (existing.expires_at !== null && new Date(existing.expires_at).getTime() <= ctx.now.getTime()) {
      throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_EXPIRED', 409, 'Đề xuất này đã hết hạn');
    }

    const validatedPayload = validateDraftProposalPayload(
      existing.action_type as ProjectAutomationProposalActionType,
      input.payload,
    );

    const nextTitle =
      input.title !== undefined
        ? input.title !== null && input.title.length > 0
          ? input.title
          : null
        : existing.title;
    const nextReason =
      input.reason !== undefined
        ? input.reason !== null && input.reason.length > 0
          ? input.reason
          : null
        : existing.reason;

    const existingUpdatedMs = new Date(existing.updated_at).getTime();
    const nextUpdatedAt = new Date(Math.max(ctx.now.getTime(), existingUpdatedMs + 1));

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_automation_proposal')
      .set({
        title: nextTitle,
        reason: nextReason,
        payload: JSON.stringify(validatedPayload),
        updated_at: nextUpdatedAt,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as ProposalRow;

    const proposal = toProposalView(updated);
    const actionType = proposal.actionType;
    ctx.audit({
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
    });
    await ctx.emit('projects.automation.proposal.draft_updated', {
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
    });

    return { proposal };
  },
});

export const projectAutomationProposalApprove = defineCommand({
  name: 'projects.automation.proposal.approve',
  input: zProjectAutomationProposalApproveFields,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  // Calls projects.portal.feedback_reply / projects.task.* / projects.triage.accept via ctx.run so omits writes.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectAutomationProposalApproveResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proposalId)
      .forUpdate()
      .executeTakeFirst()) as ProposalRow | undefined;

    if (!existing) throw proposalNotFound();
    if (existing.action_type === 'create_milestone_invoice_draft') {
      assertCanManage(ctx, project, userId);
    }
    if (existing.status !== 'pending') {
      throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
    }
    if (existing.expires_at !== null && new Date(existing.expires_at).getTime() <= ctx.now.getTime()) {
      await ctx.trx
        .updateTable('ludy_projects.project_automation_proposal')
        .set({ status: 'expired', updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .executeTakeFirst();
      throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_EXPIRED', 409, 'Đề xuất này đã hết hạn');
    }
    if (
      input.expectedUpdatedAt !== undefined &&
      toIso(existing.updated_at) !== toIso(input.expectedUpdatedAt)
    ) {
      throw new DomainError(
        'PROJECT_AUTOMATION_PROPOSAL_STALE',
        409,
        'Đề xuất tự động hóa vừa được chỉnh sửa sau khi bạn mở; hãy tải lại và kiểm tra phiên bản mới trước khi duyệt',
      );
    }

    const payload = asRecord(existing.payload);
    if (payload.needsVyGeneration === true) {
      throw invalidProposal('Đề xuất tự động chưa được @Vy soạn nội dung chi tiết nên chưa thể duyệt áp dụng');
    }
    let appliedCount = 0;
    let updatedPayloadOverride: Record<string, unknown> | null = null;

    switch (existing.action_type as ProjectAutomationProposalActionType) {
      case 'send_portal_reply': {
        const parsed = zApprovePortalReplyPayload.safeParse(payload);
        if (!parsed.success) throw invalidProposal('Thiếu thông tin phản hồi cổng khách hàng để gửi');
        await ctx.run('projects.portal.feedback.reply', {
          feedbackId: parsed.data.feedbackId,
          replyBody: parsed.data.replyBody,
        });
        appliedCount = 1;
        break;
      }
      case 'change_committed_due_date': {
        const parsed = zApproveDueDatePayload.safeParse(payload);
        const targetTaskId = parsed.success ? (parsed.data.taskId ?? existing.task_id) : existing.task_id;
        if (!parsed.success || !targetTaskId) throw invalidProposal('Thiếu thông tin ngày hạn công việc');
        await ctx.run('projects.task.set_dates', {
          projectId: project.id,
          taskId: targetTaskId,
          due: parsed.data.due,
          ...(parsed.data.startOn !== undefined ? { startOn: parsed.data.startOn } : {}),
        });
        appliedCount = 1;
        break;
      }
      case 'bulk_edit': {
        const parsed = zApproveBulkEditPayload.safeParse(payload);
        if (!parsed.success) throw invalidProposal('Dữ liệu chỉnh sửa hàng loạt không hợp lệ');
        await ctx.run('projects.task.bulk_update', {
          projectId: project.id,
          ...parsed.data,
        });
        for (let idx = 0; idx < parsed.data.taskIds.length; idx += 1) {
          appliedCount += 1;
        }
        break;
      }
      case 'draft_subtasks': {
        const parsed = zApproveSubtasksPayload.safeParse(payload);
        const parentTaskId = parsed.success ? (parsed.data.taskId ?? existing.task_id) : existing.task_id;
        if (!parsed.success || !parentTaskId) throw invalidProposal('Thiếu công việc cha hoặc danh sách việc con để tạo');
        for (const title of parsed.data.subtaskTitles) {
          await ctx.run('projects.task.create_sub_issue', {
            projectId: project.id,
            parentTaskId,
            title,
          });
          appliedCount += 1;
        }
        break;
      }
      case 'triage_suggest': {
        const parsed = zApproveTriagePayload.safeParse(payload);
        if (!parsed.success) throw invalidProposal('Dữ liệu phân loại công việc không hợp lệ');
        const targetTaskId = parsed.data.taskId ?? existing.task_id;
        if (parsed.data.triageItemId) {
          const accepted = await ctx.run<{ item: { acceptedTaskId: string | null } }>('projects.triage.accept', {
            itemId: parsed.data.triageItemId,
            ...(parsed.data.priority !== undefined && parsed.data.priority !== null ? { priority: parsed.data.priority } : {}),
          });
          const createdTaskId = accepted.item.acceptedTaskId;
          if (createdTaskId && (parsed.data.issueType || parsed.data.labelIds?.length)) {
            await ctx.run('projects.task.set_metadata', {
              projectId: project.id,
              taskId: createdTaskId,
              ...(parsed.data.issueType ? { issueType: parsed.data.issueType } : {}),
              ...(parsed.data.labelIds ? { labelIds: parsed.data.labelIds } : {}),
            });
          }
          appliedCount = 1;
        } else if (
          targetTaskId &&
          (parsed.data.priority !== undefined ||
            parsed.data.issueType !== undefined ||
            (parsed.data.labelIds !== undefined && parsed.data.labelIds.length > 0))
        ) {
          await ctx.run('projects.task.set_metadata', {
            projectId: project.id,
            taskId: targetTaskId,
            ...(parsed.data.priority ? { priority: parsed.data.priority } : {}),
            ...(parsed.data.issueType ? { issueType: parsed.data.issueType } : {}),
            ...(parsed.data.labelIds ? { labelIds: parsed.data.labelIds } : {}),
          });
          appliedCount = 1;
        } else {
          throw invalidProposal('Thiếu công việc mục tiêu hoặc thuộc tính phân loại để áp dụng');
        }
        break;
      }
      case 'draft_portal_reply': {
        const parsed = zApproveDraftUpdatePayload.safeParse(payload);
        if (parsed.success && parsed.data.feedbackId && parsed.data.replyBody) {
          await ctx.run('projects.portal.feedback.reply', {
            feedbackId: parsed.data.feedbackId,
            replyBody: parsed.data.replyBody,
          });
          appliedCount = 1;
        } else if (parsed.success && parsed.data.portalLinkId && parsed.data.title && parsed.data.bodyMd) {
          await ctx.run('projects.portal.update.save_draft', {
            portalLinkId: parsed.data.portalLinkId,
            title: parsed.data.title,
            bodyMd: parsed.data.bodyMd,
            aiAssisted: true,
          });
          appliedCount = 1;
        } else {
          throw invalidProposal('Thiếu phản hồi cổng khách hàng hoặc bản nháp cập nhật để áp dụng');
        }
        break;
      }
      case 'draft_release_notes': {
        const parsed = zApproveDraftUpdatePayload.safeParse(payload);
        if (!parsed.success || !parsed.data.title || !parsed.data.bodyMd) {
          throw invalidProposal('Thiếu tiêu đề hoặc nội dung ghi chú phát hành để lưu bản nháp');
        }
        let portalLinkId = parsed.data.portalLinkId ?? null;
        if (!portalLinkId) {
          const activePortal = await ctx.trx
            .selectFrom('ludy_projects.portal_link')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('revoked_at', 'is', null)
            .where('expires_at', '>', ctx.now)
            .orderBy('created_at', 'asc')
            .orderBy('id', 'asc')
            .executeTakeFirst();
          portalLinkId = activePortal?.id ?? null;
        }
        if (!portalLinkId) {
          throw invalidProposal('Dự án chưa có liên kết cổng khách hàng đang hoạt động để lưu ghi chú phát hành');
        }
        await ctx.run('projects.portal.update.save_draft', {
          portalLinkId,
          title: parsed.data.title,
          bodyMd: parsed.data.bodyMd,
          aiAssisted: true,
        });
        appliedCount = 1;
        break;
      }
      case 'summarize_thread': {
        const parsed = zApproveSummarizeThreadPayload.safeParse(payload);
        const targetTaskId = parsed.success ? (parsed.data.taskId ?? existing.task_id) : existing.task_id;
        if (!parsed.success || !targetTaskId) {
          throw invalidProposal('Thiếu công việc mục tiêu hoặc nội dung tóm tắt để ghi nhận');
        }
        await ctx.run('kernel.task.comment', {
          id: targetTaskId,
          body: parsed.data.summaryText,
        });
        appliedCount = 1;
        break;
      }
      case 'create_milestone_invoice_draft': {
        assertCanManage(ctx, project, userId);
        const parsed = zApproveMilestoneInvoiceDraftPayload.safeParse(payload);
        const targetMilestoneId = existing.milestone_id ?? (parsed.success ? parsed.data.milestoneId : undefined);
        if (!parsed.success || !targetMilestoneId) {
          throw invalidProposal('Thiếu thông tin cột mốc hợp lệ để tạo hóa đơn nháp');
        }

        const milestone = (await ctx.trx
          .selectFrom('ludy_projects.project_milestone')
          .select(MILESTONE_SELECT_COLUMNS)
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', targetMilestoneId)
          .forUpdate()
          .executeTakeFirst()) as MilestoneRow | undefined;
        if (!milestone) {
          throw new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');
        }
        if (milestone.status === 'archived') {
          throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể tạo hóa đơn nháp cho cột mốc đã lưu trữ');
        }
        if (milestone.billable_amount === null || money(milestone.billable_amount).lessThanOrEqualTo(0)) {
          throw new DomainError(
            'MILESTONE_NOT_BILLABLE',
            422,
            'Cột mốc chưa có giá trị thanh toán hợp lệ để lập hóa đơn nháp',
          );
        }
        if (
          milestone.finance_draft_id !== null ||
          milestone.billing_status === 'invoiced' ||
          milestone.billing_status === 'partially_collected' ||
          milestone.billing_status === 'collected'
        ) {
          throw new DomainError(
            'MILESTONE_ALREADY_INVOICED',
            409,
            'Cột mốc này đã được lập hóa đơn hoặc đã gắn bản nháp hóa đơn',
          );
        }

        const financeOn =
          ctx.installed('finance') && (!ctx.appEnabled || (await ctx.appEnabled('finance')));
        const useFinance = financeOn && milestone.billing_currency === 'VND';

        const resolvedClientPartyId =
          parsed.data.clientPartyId !== undefined ? parsed.data.clientPartyId : project.client_party_id;
        const resolvedCertRaw =
          parsed.data.acceptanceCertificateCode?.trim() || milestone.acceptance_certificate_code?.trim() || '';
        const resolvedCertCode = SAFE_CERTIFICATE_CODE_RE.test(resolvedCertRaw) ? resolvedCertRaw : null;
        const requestedInvoiceRef =
          parsed.data.invoiceRef !== undefined && parsed.data.invoiceRef !== null && parsed.data.invoiceRef.trim() !== ''
            ? parsed.data.invoiceRef.trim().slice(0, PROJECT_MILESTONE_INVOICE_REF_MAX)
            : null;

        let financeDraftId: string | null = null;
        let paymentIntentId: string | null = null;
        let billedAmount: string;
        let invoiceRef: string;
        let effectiveVatRate: ProjectMilestoneVatRate | undefined;

        if (useFinance) {
          const draftDate = vietnamCalendarDay(ctx.now);
          effectiveVatRate = parsed.data.vatRate ?? defaultSalesVatRate(draftDate);
          if (effectiveVatRate === '8%' && !reducedRateApplies(draftDate)) {
            const tenant = await ctx.trx
              .selectFrom('ludy_kernel.tenant')
              .select('localization_pack')
              .where('org_id', '=', ctx.orgId)
              .executeTakeFirst();
            if (tenant?.localization_pack !== 'global') {
              throw new DomainError(
                'MILESTONE_BILLING_VAT_OUTSIDE_REDUCED_PERIOD',
                422,
                `Thuế suất GTGT 8% không còn hiệu lực vào ngày ${draftDate}. Vui lòng từ chối đề xuất này và tạo đề xuất mới với thuế suất phù hợp (ví dụ 10%).`,
              );
            }
          }

          const party = resolvedClientPartyId
            ? await ctx.trx
                .selectFrom('ludy_kernel.party')
                .select(['id', 'kind', 'name', 'tax_code', 'address', 'email'])
                .where('org_id', '=', ctx.orgId)
                .where('id', '=', resolvedClientPartyId)
                .executeTakeFirst()
            : undefined;

          const buyerKind: 'business' | 'individual' =
            party?.kind === 'person' ? 'individual' : 'business';
          const buyer = {
            kind: buyerKind,
            partyId: party?.id ?? null,
            taxCode: party?.tax_code?.trim().slice(0, 20) || null,
            name: party?.name?.trim().slice(0, 400) || null,
            address: party?.address?.trim().slice(0, 500) || null,
            email: party?.email?.trim().slice(0, 254) || null,
            identity: null,
          };

          const unitPriceStr = money(milestone.billable_amount)
            .toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
            .toFixed(4);
          const certSuffix = resolvedCertCode ? ` (${resolvedCertCode})` : '';
          const lineDescription = `Nghiệm thu cột mốc: ${milestone.name} - ${project.name}${certSuffix}`.slice(0, 500);

          const savedDraft = await ctx.run<{
            id: string;
            legalEntityId: string;
            state: string;
            total: string;
          }>('finance.einvoice_draft.save', {
            draftId: null,
            legalEntityId: null,
            date: draftDate,
            saleDate: null,
            lateReason: null,
            seriesId: null,
            buyer,
            lines: [
              {
                description: lineDescription,
                unit: 'Đợt',
                quantity: '1',
                unitPrice: unitPriceStr,
                vatRate: effectiveVatRate,
              },
            ],
          });

          const draftTotalDec = money(savedDraft.total);
          if (draftTotalDec.lessThanOrEqualTo(0)) {
            throw new DomainError(
              'MILESTONE_BILLING_INVALID_AMOUNT',
              422,
              'Tổng tiền hóa đơn nháp phải lớn hơn 0 đồng',
            );
          }

          financeDraftId = savedDraft.id;
          billedAmount = draftTotalDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
          invoiceRef =
            requestedInvoiceRef ??
            milestone.invoice_ref ??
            `DRAFT-${savedDraft.id.slice(0, 8).toUpperCase()}`;

          if (parsed.data.createPaymentIntent) {
            const intentAmount = draftTotalDec
              .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
              .toFixed(2)
              .replace(/\.00$/, '');
            const intentDesc = `Thu tiền cột mốc ${milestone.name} - ${project.name}`.slice(0, 500);
            // Issue #9733 explicitly scopes synchronous human-approved intent creation to 'sandbox',
            // strictly honoring finance's assertCollectionProviderAllowed trust boundary (live Tingee
            // intents require async server-side Tingee API provisioning in a separate follow-up slice).
            const createdIntent = await ctx.run<{ id: string }>(
              'finance.payment_collection.create_intent',
              {
                legalEntityId: savedDraft.legalEntityId,
                provider: 'sandbox',
                referenceKind: 'invoice',
                referenceId: savedDraft.id,
                ...(party?.id ? { partyId: party.id } : {}),
                amount: intentAmount,
                currency: 'VND',
                description: intentDesc,
              },
            );
            paymentIntentId = createdIntent.id;
          }
        } else {
          billedAmount = formatMilestoneMoneyOutput(milestone.billable_amount)!;
          invoiceRef =
            requestedInvoiceRef ??
            milestone.invoice_ref ??
            `MS-${milestone.id.slice(0, 8).toUpperCase()}`;
        }

        await ctx.trx
          .updateTable('ludy_projects.project_milestone')
          .set({
            finance_draft_id: financeDraftId,
            payment_intent_id: paymentIntentId,
            invoice_ref: invoiceRef,
            billed_amount: billedAmount,
            billed_at: ctx.now,
            billing_status: 'invoiced',
            billing_proposal_id: existing.id,
            accepted_at: milestone.accepted_at ? new Date(milestone.accepted_at) : ctx.now,
            collected_amount: milestone.collected_amount ?? '0.0000',
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', milestone.id)
          .execute();

        await ctx.emit('projects.milestone.billing_updated', {
          projectId: project.id,
          milestoneId: milestone.id,
          billingStatus: 'invoiced',
          previousBillingStatus: milestone.billing_status,
        });

        updatedPayloadOverride = {
          ...payload,
          ...(effectiveVatRate !== undefined ? { vatRate: effectiveVatRate } : {}),
          financeMode: useFinance ? 'finance_draft' : 'manual_fallback',
          financeDraftId,
          paymentIntentId,
          invoiceRef,
          billedAmount,
        };
        appliedCount = 1;
        break;
      }
    }

    const decisionNote =
      input.decisionNote !== undefined && input.decisionNote !== null && input.decisionNote.length > 0
        ? input.decisionNote
        : null;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_automation_proposal')
      .set({
        status: 'approved',
        decided_by: userId,
        decided_at: ctx.now,
        decision_note: decisionNote,
        ...(updatedPayloadOverride !== null ? { payload: JSON.stringify(updatedPayloadOverride) } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as ProposalRow;

    const proposal = toProposalView(updated);
    const actionType = proposal.actionType;
    ctx.audit({
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
      appliedCount,
      ...(proposal.decisionNote !== null
        ? { decisionNote: auditValue(AUTOMATION_PROPOSAL, 'decision_note', proposal.decisionNote) }
        : {}),
    });
    await ctx.emit('projects.automation.proposal.approved', {
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
    });
    await ctx.activity('projects.project', project.id, 'projects.automation.proposal.approved', 'Duyệt đề xuất tự động hóa');

    return zProjectAutomationProposalApproveResult.parse({ proposal, appliedCount });
  },
});

export const projectAutomationProposalReject = defineCommand({
  name: 'projects.automation.proposal.reject',
  input: zProjectAutomationProposalDecideFields,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_automation_proposal', [
      'status',
      'decided_by',
      'decided_at',
      'decision_note',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'billing_status',
      'billing_proposal_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ proposal: ProjectAutomationProposalView }> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select(['id', 'project_id', 'milestone_id', 'action_type', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.proposalId)
      .forUpdate()
      .executeTakeFirst()) as { id: string; project_id: string; milestone_id: string | null; action_type: string; status: string } | undefined;

    if (!existing) throw proposalNotFound();
    if (existing.action_type === 'create_milestone_invoice_draft') {
      assertCanManage(ctx, project, userId);
    }
    if (existing.status !== 'pending') {
      throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
    }

    const decisionNote =
      input.decisionNote !== undefined && input.decisionNote !== null && input.decisionNote.length > 0
        ? input.decisionNote
        : null;

    if (existing.action_type === 'create_milestone_invoice_draft' && existing.milestone_id) {
      const linkedMs = await ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'billing_status', 'billing_proposal_id', 'accepted_at', 'acceptance_envelope_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.milestone_id)
        .forUpdate()
        .executeTakeFirst();
      if (linkedMs && linkedMs.billing_proposal_id === existing.id && linkedMs.billing_status === 'invoice_proposed') {
        const revertedStatus: ProjectMilestoneBillingStatus = linkedMs.accepted_at
          ? 'accepted'
          : linkedMs.acceptance_envelope_id
            ? 'acceptance_sent'
            : linkedMs.status === 'completed'
              ? 'ready_for_acceptance'
              : 'none';
        await ctx.trx
          .updateTable('ludy_projects.project_milestone')
          .set({
            billing_status: revertedStatus,
            billing_proposal_id: null,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', project.id)
          .where('id', '=', linkedMs.id)
          .execute();
      }
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_automation_proposal')
      .set({
        status: 'rejected',
        decided_by: userId,
        decided_at: ctx.now,
        decision_note: decisionNote,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'rule_id',
        'run_id',
        'task_id',
        'milestone_id',
        'action_type',
        'title',
        'reason',
        'payload',
        'status',
        'tainted',
        'decided_by',
        'decided_at',
        'decision_note',
        'expires_at',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as ProposalRow;

    const proposal = toProposalView(updated);
    const actionType = proposal.actionType;
    ctx.audit({
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
      ...(proposal.decisionNote !== null
        ? { decisionNote: auditValue(AUTOMATION_PROPOSAL, 'decision_note', proposal.decisionNote) }
        : {}),
    });
    await ctx.emit('projects.automation.proposal.rejected', {
      projectId: project.id,
      proposalId: proposal.id,
      actionType,
    });
    await ctx.activity('projects.project', project.id, 'projects.automation.proposal.rejected', 'Từ chối đề xuất tự động hóa');

    return { proposal };
  },
});

export const projectAutomationDraftSource = defineQuery({
  name: 'projects.automation.draft_source',
  input: z.strictObject({ projectId: zProjectAutomationDraftRuleInput.shape.projectId }),
  access: READERS,
  handler: async (ctx, input): Promise<ProjectAutomationDraftSource> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const [aiMeta, columns, labelRows, memberRows, cycleRows, customFields, templateRows, issueTemplateRows, milestoneRows] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      loadProjectColumns(ctx.trx, ctx.orgId, project.id, false),
      ctx.trx
        .selectFrom('ludy_projects.project_label')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('name', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select('user_id')
        .where('org_id', '=', ctx.orgId)
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_cycle')
        .select(['id', 'name', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('number', 'asc')
        .execute(),
      loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, false),
      ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('is_template', '=', true)
        .where('status', '<>', 'archived')
        .orderBy('name', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_issue_template')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('name', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.project_milestone')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('name', 'asc')
        .execute(),
    ]);

    const memberIds = memberRows.map((m) => m.user_id);
    const profiles = await memberProfilesMap(ctx.trx, memberIds);
    const members = memberIds.map((id) => ({
      userId: id,
      displayName: profiles.get(id)?.displayName ?? profiles.get(id)?.email ?? id.slice(0, 8),
    }));

    let companyGrants: Array<{ id: string; label: string }> = [];
    if (ctx.role === 'owner' || ctx.role === 'admin') {
      try {
        const res = await ctx.query<Array<{ id: string; clientName: string; kind: string; revokedAt: string | null }>>(
          'kernel.mcp.grant.list',
          {},
        );
        if (res.status === 'ok') {
          companyGrants = res.value
            .filter((g) => g.kind === 'company' && g.revokedAt === null)
            .map((g) => ({ id: g.id, label: g.clientName }));
        }
      } catch {
        companyGrants = [];
      }
    }

    return {
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      projectId: project.id,
      projectName: project.name,
      columns: columns.map((c) => ({ id: c.id, name: c.name, taskStatus: c.taskStatus })),
      labels: labelRows.map((l) => ({ id: l.id, name: l.name })),
      members,
      cycles: cycleRows.map((cy) => ({ id: cy.id, name: cy.name, status: cy.status })),
      customFields: customFields.map((f) => ({
        id: f.id,
        key: f.key,
        name: f.name,
        fieldType: f.fieldType,
        optionKeys: (f.options ?? []).map((o) => o.key),
      })),
      templates: [
        ...issueTemplateRows.map((t) => ({ id: t.id, name: t.name })),
        ...templateRows.map((t) => ({ id: t.id, name: t.name })),
      ],
      milestones: milestoneRows.map((m) => ({ id: m.id, name: m.name })),
      companyGrants,
    };
  },
});

export const projectAutomationVySuggestSource = defineQuery({
  name: 'projects.automation.vy_suggest_source',
  input: z.strictObject({
    projectId: zProjectAutomationVySuggestInput.shape.projectId,
    taskId: zProjectAutomationVySuggestInput.shape.taskId,
    feedbackId: zProjectAutomationVySuggestInput.shape.feedbackId,
    cycleId: zProjectAutomationVySuggestInput.shape.cycleId,
    actionType: zProjectAutomationVySuggestInput.shape.actionType,
  }),
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectAutomationVySuggestSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertNotArchived(project);
    const [aiMeta, labelRows, bindingRow, portalLinkRow] = await Promise.all([
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_projects.project_label')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .orderBy('name', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select(['github_enabled', 'task_key_prefix'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.portal_link')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', new Date())
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .executeTakeFirst(),
    ]);

    const taskKeyPrefix = bindingRow?.github_enabled ? bindingRow.task_key_prefix : null;

    let task: ProjectAutomationVySuggestSource['task'] = null;
    let comments: Array<{ authorName: string; body: string; tainted: boolean }> = [];

    if (input.taskId) {
      const taskRow = await ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
        .select(['t.id', 'pt.task_number', 'pt.priority', 't.title', 't.description', 't.status', 't.tainted'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('pt.task_id', '=', input.taskId)
        .executeTakeFirst();
      if (!taskRow) throw taskNotFound();
      task = {
        id: taskRow.id,
        taskKey: formatProjectTaskKey(taskKeyPrefix, taskRow.task_number),
        title: taskRow.title,
        description: taskRow.description,
        status: taskRow.status,
        priority: taskRow.priority,
        tainted: Boolean(taskRow.tainted),
      };

      const commentRows = await ctx.trx
        .selectFrom('ludy_kernel.task_comment')
        .select(['author_type', 'author_id', 'body', 'tainted'])
        .where('org_id', '=', ctx.orgId)
        .where('task_id', '=', taskRow.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(VY_SUGGEST_COMMENTS_LIMIT)
        .execute();

      const authorIds = commentRows.filter((c) => c.author_type === 'user' && c.author_id).map((c) => c.author_id as string);
      const profiles = await memberProfilesMap(ctx.trx, authorIds);
      comments = commentRows.reverse().map((c) => ({
        authorName:
          c.author_type === 'user' && c.author_id
            ? (profiles.get(c.author_id)?.displayName ?? 'Member')
            : c.author_type,
        body: c.body,
        tainted: Boolean(c.tainted),
      }));
    }

    let portalFeedback: ProjectAutomationVySuggestSource['portalFeedback'] = null;
    if (input.feedbackId) {
      const fbRow = await ctx.trx
        .selectFrom('ludy_projects.portal_feedback')
        .select(['id', 'author_name', 'body'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', input.feedbackId)
        .executeTakeFirst();
      if (fbRow) {
        portalFeedback = {
          id: fbRow.id,
          authorName: fbRow.author_name,
          body: fbRow.body ?? '',
          tainted: true,
        };
      }
    }

    let shippedTasks: Array<{ taskKey: string | null; title: string }> = [];
    if (input.actionType === 'draft_release_notes') {
      let shippedQuery = ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
        .select(['pt.task_number', 't.title'])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('t.status', '=', 'done');

      if (input.cycleId) {
        shippedQuery = shippedQuery.where('pt.cycle_id', '=', input.cycleId);
      }
      const shippedRows = await shippedQuery
        .orderBy('t.done_at', 'desc')
        .orderBy('t.id', 'desc')
        .limit(VY_RELEASE_NOTES_TASKS_LIMIT)
        .execute();
      shippedTasks = shippedRows.map((r) => ({
        taskKey: formatProjectTaskKey(taskKeyPrefix, r.task_number),
        title: r.title,
      }));
    }

    return {
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
      actionType: input.actionType,
      projectName: project.name,
      task,
      comments,
      labels: labelRows.map((l) => ({ id: l.id, name: l.name })),
      shippedTasks,
      portalFeedback,
      portalLinkId: portalLinkRow?.id ?? null,
    };
  },
});

function projectCommsChannelLockKey(orgId: string, projectId: string): string {
  return `ludy_projects.project_comms_channel:${orgId}:${projectId}`;
}

async function acquireProjectCommsChannelLock(trx: Trx, orgId: string, projectId: string): Promise<void> {
  const lockKey = projectCommsChannelLockKey(orgId, projectId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(trx);
}

function reachableDispatchTriggerEvents(
  triggerEvent: ProjectAutomationTriggerEvent,
  hasTaskTarget: boolean,
  depth: number,
): ProjectAutomationTriggerEvent[] {
  const triggers = new Set<ProjectAutomationTriggerEvent>([triggerEvent]);
  if (hasTaskTarget && depth < PROJECT_AUTOMATION_RECURSION_DEPTH_MAX) {
    triggers.add('task.status_changed');
    triggers.add('task.priority_changed');
    triggers.add('custom_field.changed');
    if (triggerEvent === 'task.status_changed') {
      triggers.add('task.subtasks_all_done');
    }
  }
  return [...triggers];
}

async function dispatchMayPostCommsMessage(
  trx: Trx,
  orgId: string,
  projectId: string,
  triggerEvents: readonly ProjectAutomationTriggerEvent[],
  effectiveRuleIds?: readonly string[],
): Promise<boolean> {
  if (triggerEvents.length === 0) return false;
  if (effectiveRuleIds !== undefined && effectiveRuleIds.length === 0) return false;
  const candidateRules = await trx
    .selectFrom('ludy_projects.project_automation_rule')
    .select('actions')
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId)
    .where('enabled', '=', true)
    .where('trigger_event', 'in', [...triggerEvents])
    .$if(effectiveRuleIds !== undefined, (qb) =>
      qb.where('id', 'in', [...(effectiveRuleIds as readonly string[])]),
    )
    .execute();
  return candidateRules.some((r) =>
    asArray<ProjectAutomationAction>(r.actions).some((a) => a.type === 'post_comms_message'),
  );
}

export async function postSystemCommsMessage(
  ctx: CommandContext,
  params: {
    projectId: string;
    threadTitle: string;
    body: string;
    linkedTaskId?: string | null;
    deterministicMessageId?: string;
    commsLockHeld?: boolean;
  },
): Promise<{ channelId: string; threadId: string; messageId: string; deduplicated: boolean }> {
  if (!params.commsLockHeld) {
    await acquireProjectCommsChannelLock(ctx.trx, ctx.orgId, params.projectId);
  }

  if (params.deterministicMessageId) {
    const existingMsg = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message as m')
      .innerJoin('ludy_projects.project_comms_thread as th', (join) =>
        join.onRef('th.org_id', '=', 'm.org_id').onRef('th.id', '=', 'm.thread_id'),
      )
      .select(['m.id as message_id', 'm.thread_id', 'th.channel_id'])
      .where('m.org_id', '=', ctx.orgId)
      .where('m.id', '=', params.deterministicMessageId)
      .executeTakeFirst();
    if (existingMsg) {
      return {
        channelId: existingMsg.channel_id,
        threadId: existingMsg.thread_id,
        messageId: existingMsg.message_id,
        deduplicated: true,
      };
    }
  }

  let channel = await ctx.trx
    .selectFrom('ludy_projects.project_comms_channel')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', params.projectId)
    .where('is_default', '=', true)
    .where('archived_at', 'is', null)
    .executeTakeFirst();

  if (!channel) {
    const bySlug = await ctx.trx
      .selectFrom('ludy_projects.project_comms_channel')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', params.projectId)
      .where('slug', '=', PROJECT_COMMS_DEFAULT_CHANNEL_SLUG)
      .executeTakeFirst();
    if (bySlug) {
      channel = await ctx.trx
        .updateTable('ludy_projects.project_comms_channel')
        .set({ is_default: true, archived_at: null, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', bySlug.id)
        .returning(['id'])
        .executeTakeFirstOrThrow();
    } else {
      channel = await ctx.trx
        .insertInto('ludy_projects.project_comms_channel')
        .values({
          org_id: ctx.orgId,
          project_id: params.projectId,
          slug: PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
          name: PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
          description: '',
          is_default: true,
          archived_at: null,
          created_by: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
    }
  }

  let thread = await ctx.trx
    .selectFrom('ludy_projects.project_comms_thread')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('project_id', '=', params.projectId)
    .where('channel_id', '=', channel.id)
    .where('title', '=', params.threadTitle)
    .where('created_by', 'is', null)
    .where('status', '=', 'open')
    .where('archived_at', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(1)
    .forUpdate()
    .executeTakeFirst();

  const isNewThread = !thread;
  if (!thread) {
    thread = await ctx.trx
      .insertInto('ludy_projects.project_comms_thread')
      .values({
        org_id: ctx.orgId,
        project_id: params.projectId,
        channel_id: channel.id,
        title: params.threadTitle,
        status: 'open',
        pinned: false,
        linked_task_id: null,
        created_by: null,
        last_message_at: ctx.now,
        message_count: 1,
        archived_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
  }

  const message = await ctx.trx
    .insertInto('ludy_projects.project_comms_message')
    .values({
      ...(params.deterministicMessageId ? { id: params.deterministicMessageId } : {}),
      org_id: ctx.orgId,
      project_id: params.projectId,
      thread_id: thread.id,
      author_user_id: null,
      body: params.body,
      mentions: '[]',
      linked_task_id: params.linkedTaskId ?? null,
      reactions: '{}',
      edited_at: null,
      deleted_at: null,
      scheduled_for: null,
      published_at: null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();

  if (!isNewThread) {
    await ctx.trx
      .updateTable('ludy_projects.project_comms_thread')
      .set({
        message_count: sql<number>`message_count + 1`,
        last_message_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', thread.id)
      .execute();
  }

  return {
    channelId: channel.id,
    threadId: thread.id,
    messageId: message.id,
    deduplicated: false,
  };
}

async function recordAutomationRun(
  ctx: CommandContext,
  params: {
    projectId: string;
    ruleId: string;
    taskId: string | null;
    triggerEventId: string;
    triggerEvent: ProjectAutomationTriggerEvent;
    depth: number;
    status: ProjectAutomationRunStatus;
    detail: Record<string, unknown>;
    errorCode?: string | null;
    replaceRunId?: string;
  },
): Promise<string | null> {
  if (params.replaceRunId) {
    const updated = await ctx.trx
      .updateTable('ludy_projects.project_automation_run')
      .set({
        task_id: params.taskId,
        status: params.status,
        detail: JSON.stringify(params.detail),
        error_code: params.errorCode ?? null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', params.replaceRunId)
      .returning('id')
      .executeTakeFirst();
    return updated?.id ?? null;
  }

  const row = await ctx.trx
    .insertInto('ludy_projects.project_automation_run')
    .values({
      org_id: ctx.orgId,
      project_id: params.projectId,
      rule_id: params.ruleId,
      task_id: params.taskId,
      trigger_event_id: params.triggerEventId,
      trigger_event: params.triggerEvent,
      depth: params.depth,
      status: params.status,
      detail: JSON.stringify(params.detail),
      error_code: params.errorCode ?? null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'rule_id', 'trigger_event_id']).doNothing())
    .returning('id')
    .executeTakeFirst();

  return row?.id ?? null;
}

async function executeProjectAutomationDispatch(
  ctx: CommandContext,
  input: z.output<typeof zProjectAutomationDispatchInput>,
  options?: {
    targetRuleIds?: readonly string[];
    extraRunDetail?: Record<string, unknown>;
    skipAudit?: boolean;
  },
): Promise<ProjectAutomationDispatchResult> {
  if (input.depth > PROJECT_AUTOMATION_RECURSION_DEPTH_MAX) {
    throw new DomainError(
      'PROJECT_AUTOMATION_DEPTH_EXCEEDED',
      422,
      'Chuỗi tự động hóa vượt quá độ sâu tối đa',
    );
  }

  let projectId = input.projectId ?? null;
  if (!projectId && input.taskId) {
    const linkRow = await ctx.trx
      .selectFrom('ludy_projects.project_task')
      .select('project_id')
      .where('org_id', '=', ctx.orgId)
      .where('task_id', '=', input.taskId)
      .executeTakeFirst();
    projectId = linkRow?.project_id ?? null;
  }

  if (!projectId) {
    return {
      evaluated: 0,
      applied: 0,
      deferredLocked: 0,
      skipped: 0,
      pendingWebhooks: [],
      pendingWakes: [],
      pendingVyActions: [],
    };
  }

  const projectRow = await ctx.trx
    .selectFrom('ludy_projects.project')
    .select(['id', 'org_id', 'name', 'owner_user_id', 'status', 'is_template', 'cycles_enabled'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', projectId)
    .forShare()
    .executeTakeFirst();

  if (!projectRow || projectRow.is_template || projectRow.status === 'archived') {
    return {
      evaluated: 0,
      applied: 0,
      deferredLocked: 0,
      skipped: 0,
      pendingWebhooks: [],
      pendingWakes: [],
      pendingVyActions: [],
    };
  }

  const extraRunDetail = options?.extraRunDetail;
  const withExtraDetail = (detail: Record<string, unknown>): Record<string, unknown> =>
    extraRunDetail ? { ...detail, ...extraRunDetail } : detail;
  const effectiveRuleIds = options?.targetRuleIds ?? input.ruleIds;

  // Canonical lock order across event dispatch, overdue sweep, retries, and chained rules (#8640):
  // acquire the project Comms channel advisory lock BEFORE any rule or task row lock whenever any
  // reachable enabled rule in this dispatch can post to Project Comms.
  const reachableTriggers = reachableDispatchTriggerEvents(
    input.triggerEvent,
    Boolean(input.taskId),
    input.depth,
  );
  let commsLockHeld = false;
  if (
    await dispatchMayPostCommsMessage(
      ctx.trx,
      ctx.orgId,
      projectRow.id,
      reachableTriggers,
      effectiveRuleIds,
    )
  ) {
    await acquireProjectCommsChannelLock(ctx.trx, ctx.orgId, projectRow.id);
    commsLockHeld = true;
  }

  const triggeredAt = input.triggeredAt ?? ctx.now.toISOString();
  let evaluated = 0;
  let applied = 0;
  let deferredLocked = 0;
  let skippedRuns = 0;
  const pendingWebhooks: ProjectAutomationPendingWebhook[] = [];
  const pendingWakes: ProjectAutomationPendingWake[] = [];
  const pendingVyActions: ProjectAutomationDispatchResult['pendingVyActions'] = [];
  const aiMetaCache: { loaded: boolean; aiStopped: boolean; aiBudgetSpent: boolean } = {
    loaded: false,
    aiStopped: false,
    aiBudgetSpent: false,
  };
  const taskKeyPrefixCache: { loaded: boolean; prefix: string | null } = {
    loaded: false,
    prefix: null,
  };
  const getTaskKeyPrefix = async (): Promise<string | null> => {
    if (!taskKeyPrefixCache.loaded) {
      const binding = await ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select(['github_enabled', 'task_key_prefix'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', projectRow.id)
        .executeTakeFirst();
      taskKeyPrefixCache.prefix = binding?.github_enabled ? binding.task_key_prefix : null;
      taskKeyPrefixCache.loaded = true;
    }
    return taskKeyPrefixCache.prefix;
  };

  const runRulesForEvent = async (
    triggerEvent: ProjectAutomationTriggerEvent,
    targetTaskId: string | null,
    depth: number,
    currentTriggerEventId: string,
    eventFieldId: string | null = null,
  ): Promise<void> => {
    const rules = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_rule')
      .select(['id', 'name', 'trigger_event', 'trigger_config', 'conditions', 'actions', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectRow.id)
      .where('enabled', '=', true)
      .where('trigger_event', '=', triggerEvent)
      .$if(effectiveRuleIds !== undefined, (qb) =>
        qb.where('id', 'in', [...(effectiveRuleIds as readonly string[])]),
      )
      .orderBy('position', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()) as Array<{
      id: string;
      name: string;
      trigger_event: string;
      trigger_config: unknown;
      conditions: unknown;
      actions: unknown;
      updated_at: Date | string;
    }>;

    if (rules.length === 0) return;

    let taskState = targetTaskId
      ? await loadDispatchTaskState(ctx.trx, ctx.orgId, projectRow.id, targetTaskId)
      : null;
    const conditionTaskState: DispatchTaskState | null = taskState
      ? { ...taskState, labelIds: new Set(taskState.labelIds) }
      : null;
    const fieldValues =
      taskState !== null
        ? await loadTaskFieldValuesMap(ctx.trx, ctx.orgId, projectRow.id, taskState.taskId)
        : new Map<string, CustomFieldValueRow>();
    const todayVn = triggerEvent === 'task.due_soon' ? vietnamCalendarDay(ctx.now) : null;
    const taskDueVn =
      triggerEvent === 'task.due_soon' && taskState?.due ? vietnamCalendarDay(new Date(taskState.due)) : null;

    let statusChangedByRule = false;
    let priorityChangedByRule = false;
    const changedCustomFieldIdsByRule = new Set<string>();

    for (const rule of rules) {
      const ruleConfig = parseStoredTriggerConfig(triggerEvent, rule.trigger_config);
      if (triggerEvent === 'custom_field.changed') {
        if (!taskState) {
          continue;
        }
        if (ruleConfig?.fieldId && ruleConfig.fieldId !== eventFieldId) {
          continue;
        }
      }
      if (triggerEvent === 'task.due_soon') {
        if (
          !taskState ||
          !taskDueVn ||
          !todayVn ||
          taskState.status === 'done' ||
          taskState.status === 'cancelled'
        ) {
          continue;
        }
        if (input.dueOn && input.dueOn !== taskDueVn) {
          continue;
        }
        const daysUntilDue = calendarDaysBetweenYmd(todayVn, taskDueVn);
        const daysBefore = ruleConfig?.daysBefore ?? PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT;
        if (daysUntilDue < 0 || daysUntilDue > daysBefore) {
          continue;
        }
      }

      const effectiveDueOn = triggerEvent === 'task.due_soon' ? (taskDueVn ?? input.dueOn) : input.dueOn;
      const runDetailContext = (base: Record<string, unknown>): Record<string, unknown> =>
        withExtraDetail({
          ...base,
          ...(input.meetingId ? { meetingId: input.meetingId } : {}),
          ...(input.actionItemId ? { actionItemId: input.actionItemId } : {}),
          ...(effectiveDueOn ? { dueOn: effectiveDueOn } : {}),
          ...(eventFieldId ? { fieldId: eventFieldId } : {}),
        });

      const lockScope = `${rule.id}:${currentTriggerEventId}`;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(${ctx.orgId}), pg_catalog.hashtext(${lockScope}))`.execute(
        ctx.trx,
      );
      const existingRun = await ctx.trx
        .selectFrom('ludy_projects.project_automation_run')
        .select(['id', 'status', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('rule_id', '=', rule.id)
        .where('trigger_event_id', '=', currentTriggerEventId)
        .executeTakeFirst();
      const ruleUpdatedAt = rule.updated_at instanceof Date ? rule.updated_at : new Date(rule.updated_at);
      const existingUpdatedAt = existingRun
        ? existingRun.updated_at instanceof Date
          ? existingRun.updated_at
          : new Date(existingRun.updated_at)
        : null;
      // A failed or skipped meeting-rule or due_soon run can recover once the rule is edited after the failure (#7597, #9408),
      // without weakening the once-per-event guarantee for applied runs or bypassing meeting-reader checks.
      const replaceRunId =
        existingRun !== undefined &&
        (isProjectAutomationMeetingTrigger(triggerEvent) || triggerEvent === 'task.due_soon') &&
        (existingRun.status === 'failed' || existingRun.status === 'skipped') &&
        existingUpdatedAt !== null &&
        ruleUpdatedAt.getTime() > existingUpdatedAt.getTime()
          ? existingRun.id
          : undefined;
      if (existingRun && replaceRunId === undefined) continue;

      evaluated += 1;

      if (depth > PROJECT_AUTOMATION_RECURSION_DEPTH_MAX) {
        skippedRuns += 1;
        await recordAutomationRun(ctx, {
          projectId: projectRow.id,
          ruleId: rule.id,
          taskId: taskState?.taskId ?? targetTaskId,
          triggerEventId: currentTriggerEventId,
          triggerEvent,
          depth: PROJECT_AUTOMATION_RECURSION_DEPTH_MAX,
          status: 'skipped',
          detail: runDetailContext({ reason: 'recursion_depth_exceeded', attemptedDepth: depth }),
          errorCode: 'PROJECT_AUTOMATION_DEPTH_EXCEEDED',
        });
        continue;
      }

      const conditions = asArray<ProjectAutomationCondition>(rule.conditions);
      const actions = asArray<ProjectAutomationAction>(rule.actions);

      // A rule that starts from a meeting has no condition and runs only the actions that need no task (#7090). Rule create and update refuse anything else; a row written another way is refused here, at run time.
      if (isProjectAutomationMeetingTrigger(triggerEvent) && projectAutomationMeetingRuleProblem(triggerEvent, conditions, actions) !== null) {
        skippedRuns += 1;
        await recordAutomationRun(ctx, {
          projectId: projectRow.id,
          ruleId: rule.id,
          taskId: null,
          triggerEventId: currentTriggerEventId,
          triggerEvent,
          depth,
          status: 'skipped',
          detail: runDetailContext({ reason: 'meeting_rule_not_allowed' }),
          ...(replaceRunId ? { replaceRunId } : {}),
        });
        continue;
      }

      if (
        isProjectAutomationProjectLevelTrigger(triggerEvent) &&
        projectAutomationProjectLevelRuleProblem(triggerEvent, conditions, actions) !== null
      ) {
        skippedRuns += 1;
        await recordAutomationRun(ctx, {
          projectId: projectRow.id,
          ruleId: rule.id,
          taskId: null,
          triggerEventId: currentTriggerEventId,
          triggerEvent,
          depth,
          status: 'skipped',
          detail: runDetailContext({ reason: 'project_level_rule_not_allowed' }),
        });
        continue;
      }

      if (!evaluateRuleConditions(conditions, conditionTaskState, fieldValues, input.overdueDays, ctx.now, input.goalHealth ?? null)) {
        skippedRuns += 1;
        // Do not burn the per-(rule, due) idempotency key for threshold rules on task.overdue before overdue_days is reached.
        if (triggerEvent !== 'task.overdue' || extraRunDetail !== undefined) {
          await recordAutomationRun(ctx, {
            projectId: projectRow.id,
            ruleId: rule.id,
            taskId: taskState?.taskId ?? targetTaskId,
            triggerEventId: currentTriggerEventId,
            triggerEvent,
            depth,
            status: 'skipped',
            detail: runDetailContext({ reason: 'conditions_not_matched' }),
            ...(replaceRunId ? { replaceRunId } : {}),
          });
        }
        continue;
      }

      const hasMutatingAction = actions.some((a) => MUTATING_TIER1_ACTIONS.has(a.type));
      if (
        hasMutatingAction &&
        taskState !== null &&
        isTaskCheckedOut(taskState.checkoutRunId, taskState.lockExpiresAt, ctx.now)
      ) {
        deferredLocked += 1;
        await recordAutomationRun(ctx, {
          projectId: projectRow.id,
          ruleId: rule.id,
          taskId: taskState.taskId,
          triggerEventId: currentTriggerEventId,
          triggerEvent,
          depth,
          status: 'deferred_locked',
          detail: runDetailContext({
            reason: 'task_checked_out',
            checkoutRunId: taskState.checkoutRunId,
          }),
          errorCode: 'TASK_CHECKED_OUT',
          ...(replaceRunId ? { replaceRunId } : {}),
        });
        continue;
      }

        const savepointName = `rule_${rule.id.replace(/[^a-z0-9]/gi, '_')}`;
        await sql.raw(`SAVEPOINT ${savepointName}`).execute(ctx.trx);

        const executedActions: string[] = [];
        let assigneeDropped = false;
        const ruleWebhooks: ProjectAutomationPendingWebhook[] = [];
        const ruleWakes: ProjectAutomationPendingWake[] = [];
        const ruleVyActions: Array<{
          actionType: ProjectAutomationVyActionType;
          feedbackId: string | null;
        }> = [];
        let actionErrorCode: string | null = null;
        let actionErrorMessage: string | null = null;
        let ruleStatusChanged = false;
        let rulePriorityChanged = false;
        const ruleChangedCustomFieldIds = new Set<string>();
        let createdTaskId: string | null = null;

        try {
          if (taskState !== null && hasMutatingAction) {
            await ctx.trx
              .selectFrom('ludy_kernel.task')
              .select('id')
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', taskState.taskId)
              .forUpdate()
              .executeTakeFirst();
          }

          for (let actionIndex = 0; actionIndex < actions.length; actionIndex += 1) {
            const action = actions[actionIndex]!;
            switch (action.type) {
              case 'set_status': {
                if (!taskState) break;
                const changed = await applyStatusTransitionInsideDispatch(
                  ctx,
                  projectRow.id,
                  taskState,
                  action.status,
                  null,
                );
                if (changed) ruleStatusChanged = true;
                executedActions.push('set_status');
                break;
              }
              case 'set_column': {
                if (!taskState) break;
                const col = await ctx.trx
                  .selectFrom('ludy_projects.project_column')
                  .select(['id', 'task_status'])
                  .where('org_id', '=', ctx.orgId)
                  .where('project_id', '=', projectRow.id)
                  .where('id', '=', action.columnId)
                  .executeTakeFirst();
                if (!col) throw new DomainError('COLUMN_NOT_FOUND', 404, 'Không tìm thấy cột trên bảng dự án');
                const changed = await applyStatusTransitionInsideDispatch(
                  ctx,
                  projectRow.id,
                  taskState,
                  col.task_status as TaskStatus,
                  col.id,
                );
                if (changed) ruleStatusChanged = true;
                executedActions.push('set_column');
                break;
              }
              case 'set_priority': {
                if (!taskState) break;
                if (taskState.priority !== action.priority) {
                  await ctx.trx
                    .updateTable('ludy_projects.project_task')
                    .set({ priority: action.priority })
                    .where('org_id', '=', ctx.orgId)
                    .where('project_id', '=', projectRow.id)
                    .where('task_id', '=', taskState.taskId)
                    .executeTakeFirst();
                  taskState.priority = action.priority;
                  rulePriorityChanged = true;
                }
                executedActions.push('set_priority');
                break;
              }
              case 'assign_member': {
                if (!taskState) break;
                let targetPosId: string | null = null;
                if (action.userId !== null) {
                  targetPosId = await resolvePositionForOrgMember(
                    ctx.trx,
                    ctx.orgId,
                    action.userId,
                    taskState.legalEntityId,
                  );
                  if (!targetPosId) {
                    throw new DomainError('POSITION_NOT_FOUND', 404, 'Thành viên chưa có vị trí phù hợp pháp nhân');
                  }
                }
                if (taskState.assigneePositionId !== targetPosId) {
                  await ctx.trx
                    .updateTable('ludy_kernel.task')
                    .set({
                      assignee_position_id: targetPosId,
                      updated_at: ctx.now,
                      revision: sql<number>`revision + 1`,
                    })
                    .where('org_id', '=', ctx.orgId)
                    .where('id', '=', taskState.taskId)
                    .executeTakeFirst();
                  taskState.assigneePositionId = targetPosId;
                  taskState.assigneeUserId = action.userId;
                }
                executedActions.push('assign_member');
                break;
              }
              case 'add_label': {
                if (!taskState) break;
                if (!taskState.labelIds.has(action.labelId)) {
                  const nextLabels = [...taskState.labelIds, action.labelId];
                  if (nextLabels.length > PROJECT_TASK_LABELS_MAX) {
                    throw new DomainError('PROJECT_TASK_LABELS_MAX', 422, 'Mỗi việc chỉ gắn tối đa 10 nhãn');
                  }
                  const validIds = await validateProjectLabelIds(ctx.trx, ctx.orgId, projectRow.id, nextLabels);
                  await syncTaskLabels(ctx.trx, ctx.orgId, projectRow.id, taskState.projectTaskId, ctx.now, validIds);
                  taskState.labelIds = new Set(validIds);
                }
                executedActions.push('add_label');
                break;
              }
              case 'remove_label': {
                if (!taskState) break;
                if (taskState.labelIds.has(action.labelId)) {
                  const nextLabels = [...taskState.labelIds].filter((id) => id !== action.labelId);
                  await syncTaskLabels(ctx.trx, ctx.orgId, projectRow.id, taskState.projectTaskId, ctx.now, nextLabels);
                  taskState.labelIds = new Set(nextLabels);
                }
                executedActions.push('remove_label');
                break;
              }
              case 'set_custom_field': {
                if (!taskState) break;
                const hasValue =
                  action.textValue !== undefined ||
                  action.numericValue !== undefined ||
                  action.currencyCode !== undefined ||
                  action.dateValue !== undefined ||
                  action.boolValue !== undefined ||
                  action.optionKeys !== undefined;
                const cfResult = await applyBulkCustomFieldUpdates(ctx, projectRow.id, [taskState.taskId], [
                  {
                    fieldId: action.fieldId,
                    value: hasValue
                      ? {
                          textValue: action.textValue ?? null,
                          numericValue: action.numericValue ?? null,
                          currencyCode: action.currencyCode ?? null,
                          dateValue: action.dateValue ?? null,
                          boolValue: action.boolValue ?? null,
                          optionKeys: action.optionKeys ?? null,
                        }
                      : null,
                  },
                ]);
                for (const changedFieldId of cfResult.changedFieldIds) {
                  ruleChangedCustomFieldIds.add(changedFieldId);
                }
                executedActions.push('set_custom_field');
                break;
              }
              case 'create_subtasks_from_template': {
                if (!taskState) break;
                await createSubtasksInsideDispatch(ctx, projectRow.id, taskState, action);
                executedActions.push('create_subtasks_from_template');
                break;
              }
              case 'move_to_next_cycle': {
                if (!taskState) break;
                let currentNumber = -1;
                if (taskState.cycleId) {
                  const curCycle = await loadCycle(ctx.trx, ctx.orgId, projectRow.id, taskState.cycleId, false);
                  currentNumber = curCycle.number;
                }
                const nextCycle = await ctx.trx
                  .selectFrom('ludy_projects.project_cycle')
                  .select('id')
                  .where('org_id', '=', ctx.orgId)
                  .where('project_id', '=', projectRow.id)
                  .where('status', 'in', ['active', 'upcoming'])
                  .where('number', '>', currentNumber)
                  .orderBy('number', 'asc')
                  .limit(1)
                  .executeTakeFirst();
                if (!nextCycle) {
                  throw new DomainError('CYCLE_NOT_FOUND', 404, 'Không tìm thấy chu kỳ kế tiếp trong dự án');
                }
                if (taskState.cycleId !== nextCycle.id) {
                  await ctx.trx
                    .updateTable('ludy_projects.project_task')
                    .set({ cycle_id: nextCycle.id })
                    .where('org_id', '=', ctx.orgId)
                    .where('project_id', '=', projectRow.id)
                    .where('task_id', '=', taskState.taskId)
                    .executeTakeFirst();
                  taskState.cycleId = nextCycle.id;
                }
                executedActions.push('move_to_next_cycle');
                break;
              }
              case 'create_task': {
                const made = await createRuleTaskInsideDispatch(ctx, projectRow.id, action);
                createdTaskId = made.taskId;
                if (made.assigneeDropped) assigneeDropped = true;
                executedActions.push('create_task');
                break;
              }
              case 'notify_member': {
                const recipients = new Set<string>();
                if (action.target === 'assignee' && taskState?.assigneeUserId) {
                  recipients.add(taskState.assigneeUserId);
                } else if (action.target === 'creator' && taskState?.createdById) {
                  recipients.add(taskState.createdById);
                } else if (action.target === 'project_owner' && projectRow.owner_user_id) {
                  recipients.add(projectRow.owner_user_id);
                } else if (action.target === 'specific_member' && action.userId) {
                  recipients.add(action.userId);
                }
                if (recipients.size > 0) {
                  await notifyMembers(ctx, {
                    kind: 'projects.automation_alert',
                    users: [...recipients],
                    key: `projects:auto:${rule.id}:${currentTriggerEventId}`,
                    subject: taskState
                      ? { type: 'kernel.task', id: taskState.taskId }
                      : { type: 'projects.project', id: projectRow.id },
                    legalEntityId: taskState?.legalEntityId ?? null,
                    detail: {
                      projectId: projectRow.id,
                      ruleId: rule.id,
                      triggerEvent,
                    },
                    eventId: currentTriggerEventId,
                  });
                }
                executedActions.push('notify_member');
                break;
              }
              case 'emit_webhook': {
                const normalizedUrl = normalizeSafeHttpsAutomationUrl(action.url);
                if (!normalizedUrl) {
                  throw invalidRule('URL webhook bắt buộc dùng HTTPS an toàn');
                }
                ruleWebhooks.push({
                  runId: '',
                  projectId: projectRow.id,
                  ruleId: rule.id,
                  taskId: taskState?.taskId ?? targetTaskId,
                  url: normalizedUrl,
                  triggerEvent,
                  triggeredAt,
                });
                executedActions.push('emit_webhook');
                break;
              }
              case 'post_comms_message': {
                // Project Comms is project-scoped without legal-entity RLS; never leak le_scope-restricted task fields or IDs into project-wide Comms.
                const redactLeScopedTask = taskState !== null && taskState.legalEntityId !== null;
                const taskKey =
                  taskState && !redactLeScopedTask
                    ? formatProjectTaskKey(await getTaskKeyPrefix(), taskState.taskNumber)
                    : null;
                const effectiveOverdueDays = redactLeScopedTask
                  ? null
                  : input.overdueDays !== undefined
                    ? input.overdueDays
                    : taskState?.due && ctx.now.getTime() > new Date(taskState.due).getTime()
                      ? Math.floor((ctx.now.getTime() - new Date(taskState.due).getTime()) / DAY_MS)
                      : null;
                const body = interpolateAutomationCommsMessage(action.messageTemplate, {
                  projectName: projectRow.name,
                  ruleName: rule.name,
                  taskKey,
                  taskTitle: redactLeScopedTask ? null : (taskState?.title ?? null),
                  taskPriority: redactLeScopedTask ? null : (taskState?.priority ?? null),
                  taskStatus: redactLeScopedTask ? null : (taskState?.status ?? null),
                  overdueDays: effectiveOverdueDays,
                  isMeetingTrigger: isProjectAutomationMeetingTrigger(triggerEvent),
                  redactTaskFields: redactLeScopedTask,
                });
                const deterministicMessageId = deriveDeterministicUuidV5(
                  AUTOMATION_COMMS_MESSAGE_NAMESPACE,
                  `${ctx.orgId}:${rule.id}:${currentTriggerEventId}:${actionIndex}`,
                );
                await postSystemCommsMessage(ctx, {
                  projectId: projectRow.id,
                  threadTitle: PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
                  body,
                  linkedTaskId: redactLeScopedTask ? null : (taskState?.taskId ?? null),
                  deterministicMessageId,
                  commsLockHeld,
                });
                executedActions.push('post_comms_message');
                break;
              }
              case 'wake_mcp_agent': {
                // No wake is sent for a meeting event yet (#7090): the wake body of an MCP agent has a fixed list of triggers.
                if (isProjectAutomationMeetingTrigger(triggerEvent)) break;
                // Project-level triggers (goal.health_changed, cycle.started, milestone.completed, budget.threshold_crossed) and Wave 23 triggers also skip MCP wake until ludy_kernel.mcp_wake_body_ok widens its trigger allowlist.
                if (isProjectAutomationProjectLevelTrigger(triggerEvent)) break;
                if (triggerEvent === 'task.due_soon' || triggerEvent === 'custom_field.changed') break;
                ruleWakes.push({
                  runId: '',
                  projectId: projectRow.id,
                  ruleId: rule.id,
                  taskId: taskState?.taskId ?? targetTaskId,
                  grantId: action.grantId ?? null,
                  triggerEvent,
                  priority: taskState?.priority ?? null,
                  status: taskState?.status ?? null,
                  triggeredAt,
                });
                executedActions.push('wake_mcp_agent');
                break;
              }
              case 'vy_triage_suggest':
              case 'vy_summarize_thread':
              case 'vy_draft_subtasks':
              case 'vy_draft_release_notes':
              case 'vy_draft_portal_reply': {
                const proposalAction = vyActionToProposalType(action.type);
                if (proposalAction) {
                  if (!aiMetaCache.loaded) {
                    const meta = await loadProjectsAiMeta(ctx.trx, ctx.orgId);
                    aiMetaCache.aiStopped = meta.aiStopped;
                    aiMetaCache.aiBudgetSpent = meta.aiBudgetSpent;
                    aiMetaCache.loaded = true;
                  }
                  if (!aiMetaCache.aiStopped && !aiMetaCache.aiBudgetSpent) {
                    ruleVyActions.push({
                      actionType: proposalAction,
                      feedbackId: action.type === 'vy_draft_portal_reply' ? (action.feedbackId ?? null) : null,
                    });
                  }
                }
                executedActions.push(action.type);
                break;
              }
            }
          }

          await sql.raw(`RELEASE SAVEPOINT ${savepointName}`).execute(ctx.trx);
        } catch (error) {
          await sql.raw(`ROLLBACK TO SAVEPOINT ${savepointName}`).execute(ctx.trx);
          await sql.raw(`RELEASE SAVEPOINT ${savepointName}`).execute(ctx.trx);
          if (error instanceof DomainError) {
            actionErrorCode = error.code;
            actionErrorMessage = error.message;
          } else {
            actionErrorCode = 'AUTOMATION_ACTION_FAILED';
            actionErrorMessage = error instanceof Error ? error.message : 'Automation action failed';
          }
        }

        if (actionErrorCode !== null) {
          if (targetTaskId) {
            taskState = await loadDispatchTaskState(ctx.trx, ctx.orgId, projectRow.id, targetTaskId);
          }
          skippedRuns += 1;
          await recordAutomationRun(ctx, {
            projectId: projectRow.id,
            ruleId: rule.id,
            taskId: taskState?.taskId ?? targetTaskId,
            triggerEventId: currentTriggerEventId,
            triggerEvent,
            depth,
            status: 'failed',
            detail: runDetailContext({
              reason: actionErrorMessage ?? actionErrorCode,
            }),
            errorCode: actionErrorCode,
            ...(replaceRunId ? { replaceRunId } : {}),
          });
          continue;
        }

        if (ruleStatusChanged) statusChangedByRule = true;
        if (rulePriorityChanged) priorityChangedByRule = true;
        for (const changedFieldId of ruleChangedCustomFieldIds) {
          changedCustomFieldIdsByRule.add(changedFieldId);
        }

        if (
          executedActions.length === 0 &&
          ruleVyActions.length === 0 &&
          (triggerEvent === 'task.due_soon' ||
            triggerEvent === 'custom_field.changed' ||
            triggerEvent === 'budget.threshold_crossed')
        ) {
          skippedRuns += 1;
          await recordAutomationRun(ctx, {
            projectId: projectRow.id,
            ruleId: rule.id,
            taskId: taskState?.taskId ?? targetTaskId,
            triggerEventId: currentTriggerEventId,
            triggerEvent,
            depth,
            status: 'skipped',
            detail: runDetailContext({ reason: 'wake_mcp_agent_unsupported' }),
            ...(replaceRunId ? { replaceRunId } : {}),
          });
          continue;
        }

        const runId = await recordAutomationRun(ctx, {
          projectId: projectRow.id,
          ruleId: rule.id,
          taskId: taskState?.taskId ?? targetTaskId ?? createdTaskId,
          triggerEventId: currentTriggerEventId,
          triggerEvent,
          depth,
          status: 'applied',
          detail: runDetailContext({
            actions: executedActions,
            ...(input.goalId ? { goalId: input.goalId } : {}),
            ...(input.goalHealth ? { goalHealth: input.goalHealth } : {}),
            ...(input.cycleId ? { cycleId: input.cycleId } : {}),
            ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
            ...(assigneeDropped ? { assigneeDropped: true } : {}),
          }),
          ...(replaceRunId ? { replaceRunId } : {}),
        });

        if (runId) {
          applied += 1;
          for (const w of ruleWebhooks) {
            pendingWebhooks.push({ ...w, runId });
          }
          for (const wk of ruleWakes) {
            pendingWakes.push({ ...wk, runId });
          }
          for (const vy of ruleVyActions) {
            await ctx.trx
              .insertInto('ludy_projects.project_automation_proposal')
              .values({
                org_id: ctx.orgId,
                project_id: projectRow.id,
                rule_id: rule.id,
                run_id: runId,
                task_id: taskState?.taskId ?? targetTaskId,
                action_type: vy.actionType,
                title: rule.name.slice(0, 200),
                reason: 'Tạo tự động bởi quy tắc, chờ thành viên duyệt hoặc gọi @Vy soạn chi tiết',
                payload: JSON.stringify({
                  needsVyGeneration: true,
                  triggerEvent,
                  taskId: taskState?.taskId ?? targetTaskId,
                  ...(vy.feedbackId ? { feedbackId: vy.feedbackId } : {}),
                }),
                status: 'pending',
                tainted: true,
                created_by: null,
                created_at: ctx.now,
                updated_at: ctx.now,
              })
              .execute();

            pendingVyActions.push({
              runId,
              projectId: projectRow.id,
              ruleId: rule.id,
              taskId: taskState?.taskId ?? targetTaskId,
              actionType: vy.actionType,
              feedbackId: vy.feedbackId,
            });
          }
        }
      }

      if (depth < PROJECT_AUTOMATION_RECURSION_DEPTH_MAX) {
        if (statusChangedByRule && targetTaskId) {
          await runRulesForEvent(
            'task.status_changed',
            targetTaskId,
            depth + 1,
            deriveChainedTriggerEventId(currentTriggerEventId, 'task.status_changed', targetTaskId, depth + 1),
          );
        }
        if (priorityChangedByRule && targetTaskId) {
          await runRulesForEvent(
            'task.priority_changed',
            targetTaskId,
            depth + 1,
            deriveChainedTriggerEventId(currentTriggerEventId, 'task.priority_changed', targetTaskId, depth + 1),
          );
        }
        if (targetTaskId && changedCustomFieldIdsByRule.size > 0) {
          for (const changedFieldId of [...changedCustomFieldIdsByRule].sort()) {
            await runRulesForEvent(
              'custom_field.changed',
              targetTaskId,
              depth + 1,
              deriveChainedTriggerEventId(
                currentTriggerEventId,
                'custom_field.changed',
                targetTaskId,
                depth + 1,
                changedFieldId,
              ),
              changedFieldId,
            );
          }
        }
      }
    };

    await runRulesForEvent(
      input.triggerEvent,
      input.taskId ?? null,
      input.depth,
      input.triggerEventId,
      input.triggerEvent === 'custom_field.changed' ? (input.fieldId ?? null) : null,
    );

    if (
      input.triggerEvent === 'task.status_changed' &&
      input.taskId &&
      input.depth < PROJECT_AUTOMATION_RECURSION_DEPTH_MAX
    ) {
      const doneCheck = await loadDispatchTaskState(ctx.trx, ctx.orgId, projectRow.id, input.taskId);
      if (doneCheck && doneCheck.status === 'done' && doneCheck.parentProjectTaskId !== null) {
        const parentPt = await ctx.trx
          .selectFrom('ludy_projects.project_task')
          .select(['id', 'task_id'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', projectRow.id)
          .where('id', '=', doneCheck.parentProjectTaskId)
          .executeTakeFirst();
        if (parentPt) {
          const siblingStatuses = await ctx.trx
            .selectFrom('ludy_projects.project_task as pt')
            .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
            .select(['t.status'])
            .where('pt.org_id', '=', ctx.orgId)
            .where('pt.project_id', '=', projectRow.id)
            .where('pt.parent_project_task_id', '=', parentPt.id)
            .execute();
          if (siblingStatuses.length > 0 && siblingStatuses.every((s) => s.status === 'done')) {
            await runRulesForEvent(
              'task.subtasks_all_done',
              parentPt.task_id,
              input.depth + 1,
              deriveChainedTriggerEventId(input.triggerEventId, 'task.subtasks_all_done', parentPt.task_id, input.depth + 1),
            );
          }
        }
      }
    }

  if (!options?.skipAudit) {
    ctx.audit({
      projectId: projectRow.id,
      triggerEvent: input.triggerEvent,
      triggerEventId: input.triggerEventId,
      ...(input.meetingId ? { meetingId: input.meetingId } : {}),
      ...(input.actionItemId ? { actionItemId: input.actionItemId } : {}),
      ...(input.dueOn ? { dueOn: input.dueOn } : {}),
      ...(input.fieldId ? { fieldId: input.fieldId } : {}),
      ...(input.goalId ? { goalId: input.goalId } : {}),
      ...(input.goalHealth ? { goalHealth: input.goalHealth } : {}),
      ...(input.cycleId ? { cycleId: input.cycleId } : {}),
      ...(input.milestoneId ? { milestoneId: input.milestoneId } : {}),
      depth: input.depth,
      evaluated,
      applied,
      deferredLocked,
      skippedRuns,
    });
  }

  return {
    evaluated,
    applied,
    deferredLocked,
    skipped: skippedRuns,
    pendingWebhooks,
    pendingWakes,
    pendingVyActions,
  };
}

export const projectAutomationDispatch = defineCommand({
  name: 'projects.automation.dispatch',
  input: zProjectAutomationDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  // Evaluates rules and writes across project_automation_run, project_automation_proposal, project_task, and ludy_kernel.task.
  target: (input) =>
    input.projectId
      ? { type: 'projects.project', id: input.projectId }
      : input.taskId
        ? { type: 'kernel.task', id: input.taskId }
        : { type: 'projects.automation', id: input.triggerEventId },
  handler: async (ctx, input): Promise<ProjectAutomationDispatchResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới chạy được bộ xử lý tự động');
    }
    return executeProjectAutomationDispatch(ctx, input);
  },
});

export const projectAutomationRunRetry = defineCommand({
  name: 'projects.automation.run.retry',
  input: zProjectAutomationRunRetryFields,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  // Re-dispatches the rule through executeProjectAutomationDispatch across project_automation_run, project_automation_proposal, project_task, and ludy_kernel.task.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectAutomationRunRetryResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const targetRun = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_run')
      .select([
        'id',
        'project_id',
        'rule_id',
        'task_id',
        'trigger_event_id',
        'trigger_event',
        'depth',
        'status',
        'detail',
        'error_code',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst()) as RunRow | undefined;

    if (
      !targetRun ||
      (targetRun.trigger_event === 'budget.threshold_crossed' &&
        !canManageProject(ctx.role, userId, project.owner_user_id))
    ) {
      throw new DomainError('PROJECT_AUTOMATION_RUN_NOT_FOUND', 404, 'Không tìm thấy lượt thực thi quy tắc tự động');
    }
    if (isProjectAutomationMeetingTrigger(targetRun.trigger_event)) {
      throw new DomainError(
        'PROJECT_AUTOMATION_RETRY_MEETING_FORBIDDEN',
        403,
        'Không hỗ trợ chạy lại quy tắc xuất phát từ cuộc họp',
      );
    }
    if (targetRun.status !== 'failed' && targetRun.status !== 'deferred_locked') {
      throw new DomainError(
        'PROJECT_AUTOMATION_RUN_NOT_RETRYABLE',
        409,
        'Chỉ có thể chạy lại lượt thực thi bị lỗi hoặc hoãn do khóa',
      );
    }

    const rule = await ctx.trx
      .selectFrom('ludy_projects.project_automation_rule')
      .select(['id', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', targetRun.rule_id)
      .executeTakeFirst();

    if (!rule) throw ruleNotFound();
    if (!rule.enabled) {
      throw new DomainError('PROJECT_AUTOMATION_RULE_DISABLED', 409, 'Quy tắc đang tắt nên không thể chạy lại');
    }

    const targetDetail = asRecord(targetRun.detail);
    const rootRunId =
      typeof targetDetail.retryOfRunId === 'string' && PROPOSAL_TASK_UUID_RE.test(targetDetail.retryOfRunId)
        ? targetDetail.retryOfRunId
        : targetRun.id;

    const candidates = Array.from({ length: PROJECT_AUTOMATION_RUN_RETRY_MAX }, (_, idx) => {
      const attempt = idx + 1;
      return {
        attempt,
        triggerEventId: deriveRetryTriggerEventId(rootRunId, attempt),
      };
    });

    const existingRetries = await ctx.trx
      .selectFrom('ludy_projects.project_automation_run')
      .select('trigger_event_id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('rule_id', '=', targetRun.rule_id)
      .where(
        'trigger_event_id',
        'in',
        candidates.map((c) => c.triggerEventId),
      )
      .execute();

    const usedTriggerEventIds = new Set(existingRetries.map((r) => r.trigger_event_id));
    const nextCandidate = candidates.find((c) => !usedTriggerEventIds.has(c.triggerEventId));
    if (!nextCandidate) {
      throw new DomainError(
        'PROJECT_AUTOMATION_RETRY_LIMIT_EXCEEDED',
        409,
        'Lượt chạy này đã đạt giới hạn tối đa 3 lần thử lại',
      );
    }

    const retryGoalId =
      typeof targetDetail.goalId === 'string' && PROPOSAL_TASK_UUID_RE.test(targetDetail.goalId)
        ? targetDetail.goalId
        : undefined;
    const retryGoalHealth =
      typeof targetDetail.goalHealth === 'string' &&
      (PROJECT_AUTOMATION_GOAL_HEALTH_VALUES as readonly string[]).includes(targetDetail.goalHealth)
        ? (targetDetail.goalHealth as ProjectAutomationGoalHealthValue)
        : undefined;
    const retryCycleId =
      typeof targetDetail.cycleId === 'string' && PROPOSAL_TASK_UUID_RE.test(targetDetail.cycleId)
        ? targetDetail.cycleId
        : undefined;
    const retryMilestoneId =
      typeof targetDetail.milestoneId === 'string' && PROPOSAL_TASK_UUID_RE.test(targetDetail.milestoneId)
        ? targetDetail.milestoneId
        : undefined;
    const retryDueOn =
      targetRun.trigger_event === 'task.due_soon' &&
      typeof targetDetail.dueOn === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(targetDetail.dueOn)
        ? targetDetail.dueOn
        : undefined;
    const retryFieldId =
      targetRun.trigger_event === 'custom_field.changed' &&
      typeof targetDetail.fieldId === 'string' &&
      PROPOSAL_TASK_UUID_RE.test(targetDetail.fieldId)
        ? targetDetail.fieldId
        : undefined;

    const dispatch = await executeProjectAutomationDispatch(
      ctx,
      {
        projectId: project.id,
        ...(targetRun.task_id ? { taskId: targetRun.task_id } : {}),
        ...(retryGoalId ? { goalId: retryGoalId } : {}),
        ...(retryGoalHealth ? { goalHealth: retryGoalHealth } : {}),
        ...(retryCycleId ? { cycleId: retryCycleId } : {}),
        ...(retryMilestoneId ? { milestoneId: retryMilestoneId } : {}),
        ...(retryDueOn ? { dueOn: retryDueOn } : {}),
        ...(retryFieldId ? { fieldId: retryFieldId } : {}),
        triggerEventId: nextCandidate.triggerEventId,
        triggerEvent: targetRun.trigger_event as ProjectAutomationTriggerEvent,
        depth: 0,
        triggeredAt: ctx.now.toISOString(),
      },
      {
        targetRuleIds: [targetRun.rule_id],
        extraRunDetail: {
          retryOfRunId: rootRunId,
          retryAttempt: nextCandidate.attempt,
        },
        skipAudit: true,
      },
    );

    for (const webhook of dispatch.pendingWebhooks) {
      await ctx.emit('projects.automation.webhook_requested', {
        runId: webhook.runId,
        projectId: webhook.projectId,
        ruleId: webhook.ruleId,
        taskId: webhook.taskId,
        url: webhook.url,
        triggerEvent: webhook.triggerEvent,
        triggeredAt: webhook.triggeredAt,
      });
    }

    for (const wake of dispatch.pendingWakes) {
      await ctx.emit('projects.automation.wake_requested', {
        runId: wake.runId,
        projectId: wake.projectId,
        ruleId: wake.ruleId,
        taskId: wake.taskId,
        grantId: wake.grantId,
        triggerEvent: wake.triggerEvent,
        priority: wake.priority,
        status: wake.status,
        triggeredAt: wake.triggeredAt,
      });
    }

    const retriedRow = (await ctx.trx
      .selectFrom('ludy_projects.project_automation_run')
      .select([
        'id',
        'project_id',
        'rule_id',
        'task_id',
        'trigger_event_id',
        'trigger_event',
        'depth',
        'status',
        'detail',
        'error_code',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('rule_id', '=', targetRun.rule_id)
      .where('trigger_event_id', '=', nextCandidate.triggerEventId)
      .executeTakeFirst()) as RunRow | undefined;

    ctx.audit({
      projectId: project.id,
      runId: targetRun.id,
      rootRunId,
      ruleId: targetRun.rule_id,
      attempt: nextCandidate.attempt,
      triggerEventId: nextCandidate.triggerEventId,
      newRunId: retriedRow?.id ?? null,
    });
    await ctx.emit('projects.automation.run.retried', {
      projectId: project.id,
      runId: targetRun.id,
      rootRunId,
      ruleId: targetRun.rule_id,
      attempt: nextCandidate.attempt,
      newRunId: retriedRow?.id ?? null,
    });

    return zProjectAutomationRunRetryResult.parse({
      retriedFromRunId: targetRun.id,
      attempt: nextCandidate.attempt,
      triggerEventId: nextCandidate.triggerEventId,
      run: retriedRow ? toRunView(retriedRow) : null,
      dispatch,
    });
  },
});

export const projectAutomationQueueWebhook = defineCommand({
  name: 'projects.automation.queue_webhook',
  input: zProjectAutomationWebhookQueueInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_automation_run', ['updated_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới xếp hàng webhook tự động');
    }
    const normalizedUrl = normalizeSafeHttpsAutomationUrl(input.url);
    if (!normalizedUrl) {
      throw invalidRule('URL webhook bắt buộc dùng HTTPS an toàn');
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_automation_run')
      .set({ updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.runId)
      .where('rule_id', '=', input.ruleId)
      .returning('id')
      .executeTakeFirst();

    if (!updated) {
      return { queued: false };
    }

    ctx.audit({
      projectId: input.projectId,
      runId: input.runId,
      ruleId: input.ruleId,
      triggerEvent: input.triggerEvent,
    });
    await ctx.emit('projects.automation.webhook_requested', {
      runId: input.runId,
      projectId: input.projectId,
      ruleId: input.ruleId,
      taskId: input.taskId ?? null,
      url: normalizedUrl,
      triggerEvent: input.triggerEvent,
      triggeredAt: input.triggeredAt,
    });

    return { queued: true };
  },
});

export const projectAutomationQueueWake = defineCommand({
  name: 'projects.automation.queue_wake',
  input: zProjectAutomationWakeQueueInput,
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_automation_run', ['updated_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới xếp hàng đánh thức MCP');
    }

    const updated = await ctx.trx
      .updateTable('ludy_projects.project_automation_run')
      .set({ updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', input.projectId)
      .where('id', '=', input.runId)
      .where('rule_id', '=', input.ruleId)
      .returning('id')
      .executeTakeFirst();

    if (!updated) {
      return { queued: false };
    }

    ctx.audit({
      projectId: input.projectId,
      runId: input.runId,
      ruleId: input.ruleId,
      triggerEvent: input.triggerEvent,
    });
    await ctx.emit('projects.automation.wake_requested', {
      runId: input.runId,
      projectId: input.projectId,
      ruleId: input.ruleId,
      taskId: input.taskId ?? null,
      grantId: input.grantId ?? null,
      triggerEvent: input.triggerEvent,
      priority: input.priority ?? null,
      status: input.status ?? null,
      triggeredAt: input.triggeredAt,
    });

    return { queued: true };
  },
});

export const projectAutomationRecordEsignCompleted = defineCommand({
  name: 'projects.automation.record_esign_completed',
  input: zProjectAutomationRecordEsignCompletedInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', [
      'org_id',
      'project_id',
      'slug',
      'name',
      'description',
      'is_default',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', [
      'org_id',
      'project_id',
      'channel_id',
      'title',
      'status',
      'pinned',
      'linked_task_id',
      'created_by',
      'last_message_at',
      'message_count',
      'archived_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'id',
      'project_id',
      'thread_id',
      'author_user_id',
      'body',
      'mentions',
      'linked_task_id',
      'reactions',
      'edited_at',
      'deleted_at',
      'scheduled_for',
      'published_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id',
      'id',
      'user_id',
      'kind',
      'dedupe_key',
      'event_id',
      'subject_type',
      'subject_id',
      'detail',
      'created_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'accepted_at',
      'acceptance_certificate_code',
      'billing_status',
      'billing_proposal_id',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_automation_proposal', [
      'org_id',
      'project_id',
      'milestone_id',
      'action_type',
      'title',
      'reason',
      'payload',
      'status',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectAutomationRecordEsignCompletedResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới ghi nhận hoàn tất biên bản nghiệm thu');
    }

    const projectRow = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'name', 'owner_user_id', 'client_party_id', 'status', 'is_template'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.projectId)
      .forShare()
      .executeTakeFirst();

    if (!projectRow || projectRow.is_template || projectRow.status === 'archived') {
      return {
        recorded: false,
        deduplicated: false,
        notified: 0,
        channelId: null,
        threadId: null,
        messageId: null,
      };
    }

    const rawCertCode = input.certificateCode?.trim() ?? '';
    const safeCertCode = SAFE_CERTIFICATE_CODE_RE.test(rawCertCode) ? rawCertCode : null;

    // Atomically lock any milestone linked to this acceptance envelope, stamp accepted_at / cert code,
    // and queue an idempotent human-approval proposal when billable_amount > 0 (ZERO automatic Finance writes as system).
    const matchedMilestone = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'name',
        'status',
        'billable_amount',
        'billing_currency',
        'billing_status',
        'billing_due_on',
        'acceptance_envelope_id',
        'acceptance_certificate_code',
        'accepted_at',
        'billing_proposal_id',
        'finance_draft_id',
        'invoice_ref',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectRow.id)
      .where('acceptance_envelope_id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();

    let milestoneId: string | null = null;
    let proposalId: string | null = null;
    let proposalNewlyQueued = false;
    let milestoneUpdated = false;

    if (matchedMilestone && matchedMilestone.status !== 'archived') {
      milestoneId = matchedMilestone.id;
      const nextAcceptedAt = matchedMilestone.accepted_at ? new Date(matchedMilestone.accepted_at) : ctx.now;
      const nextCertCode = safeCertCode ?? matchedMilestone.acceptance_certificate_code ?? null;
      let nextBillingStatus = matchedMilestone.billing_status as ProjectMilestoneBillingStatus;
      let nextBillingProposalId = matchedMilestone.billing_proposal_id;

      if (
        nextBillingStatus === 'none' ||
        nextBillingStatus === 'ready_for_acceptance' ||
        nextBillingStatus === 'acceptance_sent'
      ) {
        nextBillingStatus = 'accepted';
      }

      const isBillable =
        matchedMilestone.billable_amount !== null && money(matchedMilestone.billable_amount).greaterThan(0);
      const alreadyInvoiced =
        matchedMilestone.finance_draft_id !== null ||
        nextBillingStatus === 'invoiced' ||
        nextBillingStatus === 'partially_collected' ||
        nextBillingStatus === 'collected';

      if (isBillable && !alreadyInvoiced) {
        const priorProposals = await ctx.trx
          .selectFrom('ludy_projects.project_automation_proposal')
          .select(['id', 'status', 'expires_at', 'payload'])
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', projectRow.id)
          .where('milestone_id', '=', matchedMilestone.id)
          .where('action_type', '=', 'create_milestone_invoice_draft')
          .orderBy('created_at', 'desc')
          .limit(20)
          .execute();

        const activeProposal = priorProposals.find(
          (p) => p.status === 'pending' || p.status === 'approved',
        );
        const alreadyHandledForEnvelope = priorProposals.find(
          (p) => asRecord(p.payload).acceptanceEnvelopeId === input.envelopeId,
        );

        if (activeProposal) {
          const isExpired =
            activeProposal.status === 'pending' &&
            activeProposal.expires_at !== null &&
            new Date(activeProposal.expires_at).getTime() <= ctx.now.getTime();
          if (isExpired) {
            await ctx.trx
              .updateTable('ludy_projects.project_automation_proposal')
              .set({ status: 'expired', updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', activeProposal.id)
              .execute();
            if (nextBillingProposalId === activeProposal.id) {
              nextBillingProposalId = null;
              if (nextBillingStatus === 'invoice_proposed') {
                nextBillingStatus = 'accepted';
              }
            }
          } else {
            proposalId = activeProposal.id;
            if (activeProposal.status === 'pending') {
              nextBillingStatus = 'invoice_proposed';
              nextBillingProposalId = activeProposal.id;
            }
          }
        } else if (alreadyHandledForEnvelope) {
          // A manager already rejected or let expire a proposal for this acceptance envelope;
          // recovery sweeps must never resurrect it or re-notify.
          proposalId = alreadyHandledForEnvelope.id;
        } else {
          const proposalPayload = {
            milestoneId: matchedMilestone.id,
            milestoneName: matchedMilestone.name,
            billableAmount: formatMilestoneMoneyOutput(matchedMilestone.billable_amount)!,
            billingCurrency: matchedMilestone.billing_currency,
            vatRate: defaultSalesVatRate(vietnamCalendarDay(ctx.now)),
            createPaymentIntent: false,
            clientPartyId: projectRow.client_party_id ?? null,
            acceptanceEnvelopeId: input.envelopeId,
            acceptanceCertificateCode: nextCertCode,
            invoiceRef: matchedMilestone.invoice_ref ?? null,
            billingDueOn: matchedMilestone.billing_due_on ?? null,
          };
          const insertedProposal = await ctx.trx
            .insertInto('ludy_projects.project_automation_proposal')
            .values({
              org_id: ctx.orgId,
              project_id: projectRow.id,
              milestone_id: matchedMilestone.id,
              action_type: 'create_milestone_invoice_draft',
              title: `Đề xuất tạo hóa đơn nháp: ${matchedMilestone.name}`.slice(0, 200),
              reason: nextCertCode
                ? `Nghiệm thu cột mốc đã ký hoàn tất qua Ludy eSign (${nextCertCode}). Chờ người phụ trách duyệt tạo hóa đơn nháp.`
                : 'Nghiệm thu cột mốc đã ký hoàn tất qua Ludy eSign. Chờ người phụ trách duyệt tạo hóa đơn nháp.',
              payload: JSON.stringify(proposalPayload),
              status: 'pending',
              tainted: true,
              created_by: null,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .returning('id')
            .executeTakeFirstOrThrow();

          proposalId = insertedProposal.id;
          proposalNewlyQueued = true;
          nextBillingStatus = 'invoice_proposed';
          nextBillingProposalId = insertedProposal.id;
        }
      }

      const needsUpdate =
        matchedMilestone.accepted_at === null ||
        matchedMilestone.acceptance_certificate_code !== nextCertCode ||
        matchedMilestone.billing_status !== nextBillingStatus ||
        matchedMilestone.billing_proposal_id !== nextBillingProposalId;

      if (needsUpdate) {
        await ctx.trx
          .updateTable('ludy_projects.project_milestone')
          .set({
            accepted_at: nextAcceptedAt,
            acceptance_certificate_code: nextCertCode,
            billing_status: nextBillingStatus,
            billing_proposal_id: nextBillingProposalId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('project_id', '=', projectRow.id)
          .where('id', '=', matchedMilestone.id)
          .execute();
        milestoneUpdated = true;
      }
    }

    // Deduplicate strictly per (org_id, project_id, envelope_id) so recovery sweeps after Projects
    // re-enablement never duplicate Comms notices or notifications even with a synthetic eventId (#8640).
    const deterministicMessageId = deriveDeterministicUuidV5(
      AUTOMATION_ESIGN_COMPLETED_NAMESPACE,
      `${ctx.orgId}:${projectRow.id}:${input.envelopeId}`,
    );
    const body = matchedMilestone
      ? safeCertCode
        ? `Biên bản nghiệm thu cột mốc "${matchedMilestone.name}" đã được ký hoàn tất qua Ludy eSign (Mã chứng thư: ${safeCertCode}).`
        : `Biên bản nghiệm thu cột mốc "${matchedMilestone.name}" đã được ký hoàn tất qua Ludy eSign.`
      : safeCertCode
        ? `Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign (Mã chứng thư: ${safeCertCode}).`
        : 'Biên bản nghiệm thu đã được ký hoàn tất qua Ludy eSign.';

    const posted = await postSystemCommsMessage(ctx, {
      projectId: projectRow.id,
      threadTitle: PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
      body,
      linkedTaskId: null,
      deterministicMessageId,
    });

    if (posted.deduplicated && !milestoneUpdated && !proposalNewlyQueued) {
      return {
        recorded: false,
        deduplicated: true,
        notified: 0,
        channelId: posted.channelId,
        threadId: posted.threadId,
        messageId: posted.messageId,
        ...(milestoneId !== null ? { milestoneId } : {}),
        ...(proposalId !== null ? { proposalId } : {}),
      };
    }

    let notified = 0;
    if (projectRow.owner_user_id) {
      if (!posted.deduplicated) {
        notified += await notifyMembers(ctx, {
          kind: 'projects.automation_alert',
          users: [projectRow.owner_user_id],
          key: `projects:esign_completed:${projectRow.id}:${input.envelopeId}`,
          subject: { type: 'projects.project', id: projectRow.id },
          detail: {
            projectId: projectRow.id,
            envelopeId: input.envelopeId,
            ...(milestoneId ? { milestoneId } : {}),
            ...(proposalId ? { proposalId } : {}),
            triggerEvent: 'esign.acceptance_completed',
          },
          eventId: input.eventId,
        });
      } else if (proposalNewlyQueued && proposalId) {
        notified += await notifyMembers(ctx, {
          kind: 'projects.automation_alert',
          users: [projectRow.owner_user_id],
          key: `projects:milestone_invoice_proposal:${projectRow.id}:${proposalId}`,
          subject: { type: 'projects.project', id: projectRow.id },
          detail: {
            projectId: projectRow.id,
            envelopeId: input.envelopeId,
            ...(milestoneId ? { milestoneId } : {}),
            proposalId,
            triggerEvent: 'esign.acceptance_completed',
          },
          eventId: input.eventId,
        });
      }
    }

    ctx.audit({
      projectId: projectRow.id,
      envelopeId: input.envelopeId,
      eventId: input.eventId,
      ...(milestoneId ? { milestoneId } : {}),
      ...(proposalId ? { proposalId } : {}),
      recorded: true,
      notified,
      threadId: posted.threadId,
      messageId: posted.messageId,
    });

    return {
      recorded: true,
      deduplicated: false,
      notified,
      channelId: posted.channelId,
      threadId: posted.threadId,
      messageId: posted.messageId,
      ...(milestoneId !== null ? { milestoneId } : {}),
      ...(proposalId !== null ? { proposalId } : {}),
    };
  },
});

export const projectAutomationCommands = [
  projectAutomationRuleCreate,
  projectAutomationRuleUpdate,
  projectAutomationRuleDelete,
  projectAutomationProposalCreate,
  projectAutomationProposalUpdateDraft,
  projectAutomationProposalApprove,
  projectAutomationProposalReject,
  projectAutomationDispatch,
  projectAutomationRunRetry,
  projectAutomationQueueWebhook,
  projectAutomationQueueWake,
  projectAutomationRecordEsignCompleted,
];

const TIER2_SIMULATE_ACTION_TYPES = new Set<string>([
  'send_portal_reply',
  'bulk_edit',
  'change_committed_due_date',
]);

function simulateActionTier(actionType: string): 1 | 2 {
  if (actionType.startsWith('vy_') || TIER2_SIMULATE_ACTION_TYPES.has(actionType)) {
    return 2;
  }
  return 1;
}

export const projectAutomationSimulate = defineQuery({
  name: 'projects.automation.simulate',
  input: zProjectAutomationSimulateInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectAutomationSimulateResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const now = new Date();
    const normalizedConfig = normalizeRuleTriggerConfig(input.triggerEvent, input.triggerConfig);
    if (normalizedConfig.fieldId) {
      const activeFields = await loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, false);
      if (!activeFields.some((f) => f.id === normalizedConfig.fieldId)) {
        throw invalidRule('Trường tùy chỉnh không tồn tại hoặc đã lưu trữ trong dự án');
      }
    }

    // A meeting event starts from a meeting, not from a task: there is no open task for a rule to match, so the dry run lists none and shows only the actions it would run (#7090).
    if (isProjectAutomationMeetingTrigger(input.triggerEvent)) {
      return {
        evaluatedCount: 0,
        matchedCount: 0,
        truncated: false,
        matches: [],
        plannedActions: input.actions.map((action) => ({
          type: action.type,
          tier: simulateActionTier(action.type),
          ...(action.type === 'post_comms_message'
            ? {
                previewMessage: interpolateAutomationCommsMessage(action.messageTemplate, {
                  projectName: project.name,
                  ruleName: '',
                  taskKey: null,
                  taskTitle: null,
                  taskPriority: null,
                  taskStatus: null,
                  overdueDays: null,
                  isMeetingTrigger: true,
                }),
              }
            : {}),
        })),
      };
    }

    const [bindingRow, rawTaskRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select(['github_enabled', 'task_key_prefix'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_task as pt')
        .innerJoin('ludy_kernel.task as t', (join) => join.onRef('t.org_id', '=', 'pt.org_id').onRef('t.id', '=', 'pt.task_id'))
        .leftJoin('ludy_kernel.position as pos', (join) =>
          join.onRef('pos.org_id', '=', 't.org_id').onRef('pos.id', '=', 't.assignee_position_id'),
        )
        .select([
          'pt.id as project_task_id',
          'pt.task_id',
          'pt.task_number',
          'pt.priority',
          'pt.issue_type',
          'pt.column_id',
          'pt.cycle_id',
          'pt.milestone_id',
          'pt.parent_project_task_id',
          't.title',
          't.description',
          't.status',
          't.assignee_position_id',
          't.created_by_id',
          't.legal_entity_id',
          't.tainted',
          't.checkout_run_id',
          't.lock_expires_at',
          't.due',
          'pos.holder_user_id as assignee_user_id',
        ])
        .where('pt.org_id', '=', ctx.orgId)
        .where('pt.project_id', '=', project.id)
        .where('t.status', 'not in', ['done', 'cancelled'])
        .orderBy('pt.created_at', 'desc')
        .orderBy('pt.id', 'asc')
        .limit(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX + 1)
        .execute(),
    ]);

    const truncated = rawTaskRows.length > PROJECT_AUTOMATION_SIMULATE_TASKS_MAX;
    const evaluatedRows = truncated ? rawTaskRows.slice(0, PROJECT_AUTOMATION_SIMULATE_TASKS_MAX) : rawTaskRows;
    const taskKeyPrefix = bindingRow?.github_enabled ? bindingRow.task_key_prefix : null;

    const labelIdsByProjectTaskId = new Map<string, Set<string>>();
    const fieldValuesByTaskId = new Map<string, Map<string, CustomFieldValueRow>>();

    if (evaluatedRows.length > 0) {
      const projectTaskIds = evaluatedRows.map((row) => row.project_task_id);
      const taskIds = evaluatedRows.map((row) => row.task_id);
      const needsLabels = input.conditions.some((c) => c.field === 'label_id');
      const needsCustomFields = input.conditions.some((c) => c.field === 'custom_field');

      const [labelRows, cfResult] = await Promise.all([
        needsLabels
          ? ctx.trx
              .selectFrom('ludy_projects.project_task_label')
              .select(['project_task_id', 'label_id'])
              .where('org_id', '=', ctx.orgId)
              .where('project_id', '=', project.id)
              .where('project_task_id', 'in', projectTaskIds)
              .execute()
          : Promise.resolve([]),
        needsCustomFields
          ? sql<CustomFieldValueRow & { task_id: string }>`
              SELECT v.task_id,
                     v.field_id,
                     f.field_type,
                     v.text_value,
                     v.numeric_value::text AS numeric_value,
                     pg_catalog.to_char(v.date_value, 'YYYY-MM-DD') AS date_value,
                     v.bool_value,
                     v.option_keys
                FROM ludy_projects.project_task_field_value v
                JOIN ludy_projects.project_custom_field f
                  ON f.org_id = v.org_id
                 AND f.project_id = v.project_id
                 AND f.id = v.field_id
               WHERE v.org_id = ${ctx.orgId}::uuid
                 AND v.project_id = ${project.id}::uuid
                 AND v.task_id = ANY(${taskIds}::uuid[])
                 AND f.archived_at IS NULL`.execute(ctx.trx)
          : Promise.resolve({ rows: [] as Array<CustomFieldValueRow & { task_id: string }> }),
      ]);

      for (const row of labelRows) {
        let set = labelIdsByProjectTaskId.get(row.project_task_id);
        if (!set) {
          set = new Set<string>();
          labelIdsByProjectTaskId.set(row.project_task_id, set);
        }
        set.add(row.label_id);
      }

      for (const row of cfResult.rows) {
        let map = fieldValuesByTaskId.get(row.task_id);
        if (!map) {
          map = new Map<string, CustomFieldValueRow>();
          fieldValuesByTaskId.set(row.task_id, map);
        }
        map.set(row.field_id, row);
      }
    }

    const emptyFieldValues = new Map<string, CustomFieldValueRow>();
    const matches: ProjectAutomationSimulateMatch[] = [];
    let firstMatchDue: Date | string | null = null;
    let firstMatchLegalEntityId: string | null = null;
    const simulateTodayVn = input.triggerEvent === 'task.due_soon' ? vietnamCalendarDay(now) : null;
    const simulateDaysBefore = normalizedConfig.daysBefore ?? PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT;
    for (const row of evaluatedRows) {
      if (input.triggerEvent === 'task.due_soon' && simulateTodayVn) {
        if (!row.due) continue;
        const dueVn = vietnamCalendarDay(new Date(row.due));
        const daysUntilDue = calendarDaysBetweenYmd(simulateTodayVn, dueVn);
        if (daysUntilDue < 0 || daysUntilDue > simulateDaysBefore) continue;
      }
      const taskState: DispatchTaskState = {
        taskId: row.task_id,
        projectTaskId: row.project_task_id,
        taskNumber: row.task_number ?? null,
        title: row.title,
        description: row.description,
        status: row.status as TaskStatus,
        priority: row.priority as ProjectTaskPriority,
        issueType: row.issue_type as ProjectTaskIssueType,
        columnId: row.column_id,
        cycleId: row.cycle_id,
        milestoneId: row.milestone_id,
        parentProjectTaskId: row.parent_project_task_id,
        assigneePositionId: row.assignee_position_id,
        assigneeUserId: row.assignee_user_id,
        createdById: row.created_by_id,
        legalEntityId: row.legal_entity_id,
        tainted: Boolean(row.tainted),
        checkoutRunId: row.checkout_run_id,
        lockExpiresAt: row.lock_expires_at,
        due: row.due,
        labelIds: labelIdsByProjectTaskId.get(row.project_task_id) ?? new Set<string>(),
      };

      const fieldValues = fieldValuesByTaskId.get(row.task_id) ?? emptyFieldValues;
      if (evaluateRuleConditions(input.conditions, taskState, fieldValues, undefined, now)) {
        if (matches.length === 0) {
          firstMatchDue = row.due;
          firstMatchLegalEntityId = row.legal_entity_id;
        }
        matches.push({
          taskId: row.task_id,
          key: formatProjectTaskKey(taskKeyPrefix, row.task_number),
          title: row.title,
          status: row.status,
          priority: row.priority,
        });
      }
    }

    const projectLevelTrigger = isProjectAutomationProjectLevelTrigger(input.triggerEvent);
    const redactFirstMatch = projectLevelTrigger || firstMatchLegalEntityId !== null;
    const firstMatch = redactFirstMatch ? null : (matches[0] ?? null);
    const firstMatchOverdueDays =
      !redactFirstMatch && firstMatchDue && now.getTime() > new Date(firstMatchDue).getTime()
        ? Math.floor((now.getTime() - new Date(firstMatchDue).getTime()) / DAY_MS)
        : null;

    const plannedActions: ProjectAutomationSimulateActionPreview[] = input.actions.map((action) => ({
      type: action.type,
      tier: simulateActionTier(action.type),
      ...(action.type === 'post_comms_message'
        ? {
            previewMessage: interpolateAutomationCommsMessage(action.messageTemplate, {
              projectName: project.name,
              ruleName: '',
              taskKey: firstMatch?.key ?? null,
              taskTitle: firstMatch?.title ?? null,
              taskPriority: firstMatch?.priority ?? null,
              taskStatus: firstMatch?.status ?? null,
              overdueDays: firstMatchOverdueDays,
              isMeetingTrigger: false,
              redactTaskFields: redactFirstMatch,
            }),
          }
        : {}),
    }));

    return {
      evaluatedCount: evaluatedRows.length,
      matchedCount: matches.length,
      truncated,
      matches,
      plannedActions,
    };
  },
});

const RECOMMENDATION_PRIORITY_ORDER: Readonly<Record<ProjectAutomationRecommendation['templateKey'], number>> = {
  overdue_escalate: 0,
  urgent_bug_alert: 1,
  triage_vy_suggest: 2,
  subtasks_done_complete: 3,
  pr_merged_done: 4,
  cycle_release_notes: 5,
};

function ruleCoversUrgentBug(conditions: readonly ProjectAutomationCondition[]): boolean {
  const hasBug = conditions.some(
    (c) =>
      c.field === 'issue_type' &&
      ((c.op === 'eq' && c.value === 'bug') || (c.op === 'in' && Array.isArray(c.value) && c.value.includes('bug'))),
  );
  const hasUrgent = conditions.some(
    (c) =>
      c.field === 'priority' &&
      ((c.op === 'eq' && c.value === 'urgent') ||
        (c.op === 'gte' && (c.value === 'urgent' || c.value === 'high')) ||
        (c.op === 'in' && Array.isArray(c.value) && c.value.includes('urgent'))),
  );
  return hasBug || hasUrgent;
}

export const projectAutomationRecommendations = defineQuery({
  name: 'projects.automation.recommendations',
  input: zProjectAutomationRecommendationsInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectAutomationRecommendationsResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const now = new Date();

    const [enabledRules, taskSignalRes, triageCountRow, gitBindingRow, activeCycleRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_projects.project_automation_rule')
        .select(['trigger_event', 'conditions'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('enabled', '=', true)
        .execute(),
      sql<{
        overdue_count: number;
        subtask_parent_count: number;
        urgent_bug_count: number;
      }>`
        SELECT pg_catalog.count(*) FILTER (
                 WHERE t.due IS NOT NULL AND t.due < ${now}::timestamptz
               )::int AS overdue_count,
               pg_catalog.count(DISTINCT pt.parent_project_task_id) FILTER (
                 WHERE pt.parent_project_task_id IS NOT NULL
               )::int AS subtask_parent_count,
               pg_catalog.count(*) FILTER (
                 WHERE pt.issue_type = 'bug' AND pt.priority = 'urgent'
               )::int AS urgent_bug_count
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ${project.id}::uuid
           AND t.status NOT IN ('done', 'cancelled')`.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_projects.project_triage_item')
        .select(sql<number>`pg_catalog.count(*)::int`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('status', '=', 'pending')
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.github_project_binding')
        .select('github_enabled')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('github_enabled', '=', true)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_projects.project_cycle')
        .select(sql<number>`pg_catalog.count(*)::int`.as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('status', 'in', ['active', 'upcoming'])
        .executeTakeFirst(),
    ]);

    const coveredTriggers = new Set(enabledRules.map((r) => r.trigger_event));
    const urgentBugCovered = enabledRules.some(
      (r) => r.trigger_event === 'task.created' && ruleCoversUrgentBug(asArray<ProjectAutomationCondition>(r.conditions)),
    );

    const taskSignals = taskSignalRes.rows[0];
    const overdueCount = Number(taskSignals?.overdue_count ?? 0);
    const subtaskParentCount = Number(taskSignals?.subtask_parent_count ?? 0);
    const urgentBugCount = Number(taskSignals?.urgent_bug_count ?? 0);
    const openTriageCount = Number(triageCountRow?.n ?? 0);
    const gitBindingCount = gitBindingRow?.github_enabled ? 1 : 0;
    const activeCycleCount = Number(activeCycleRow?.n ?? 0);

    const candidates: ProjectAutomationRecommendation[] = [];
    if (!coveredTriggers.has('task.overdue') && overdueCount > 0) {
      candidates.push({
        templateKey: 'overdue_escalate',
        triggerEvent: 'task.overdue',
        tier: 1,
        signalCount: overdueCount,
      });
    }
    if (!coveredTriggers.has('task.subtasks_all_done') && subtaskParentCount > 0) {
      candidates.push({
        templateKey: 'subtasks_done_complete',
        triggerEvent: 'task.subtasks_all_done',
        tier: 1,
        signalCount: subtaskParentCount,
      });
    }
    if (!urgentBugCovered && urgentBugCount > 0) {
      candidates.push({
        templateKey: 'urgent_bug_alert',
        triggerEvent: 'task.created',
        tier: 1,
        signalCount: urgentBugCount,
      });
    }
    if (!coveredTriggers.has('triage.received') && openTriageCount > 0) {
      candidates.push({
        templateKey: 'triage_vy_suggest',
        triggerEvent: 'triage.received',
        tier: 2,
        signalCount: openTriageCount,
      });
    }
    if (!coveredTriggers.has('github.pr_merged') && gitBindingCount > 0) {
      candidates.push({
        templateKey: 'pr_merged_done',
        triggerEvent: 'github.pr_merged',
        tier: 1,
        signalCount: gitBindingCount,
      });
    }
    if (!coveredTriggers.has('cycle.completed') && activeCycleCount > 0) {
      candidates.push({
        templateKey: 'cycle_release_notes',
        triggerEvent: 'cycle.completed',
        tier: 2,
        signalCount: activeCycleCount,
      });
    }

    candidates.sort((a, b) => {
      if (b.signalCount !== a.signalCount) return b.signalCount - a.signalCount;
      return RECOMMENDATION_PRIORITY_ORDER[a.templateKey] - RECOMMENDATION_PRIORITY_ORDER[b.templateKey];
    });

    return {
      projectId: project.id,
      recommendations: candidates.slice(0, PROJECT_AUTOMATION_RECOMMENDATIONS_MAX),
    };
  },
});

export const projectAutomationSlaSummary = defineQuery({
  name: 'projects.automation.sla_summary',
  input: zProjectAutomationSlaSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectAutomationSlaSummaryResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const now = new Date();
    const triageSlaHours = input.triageSlaHours;
    const twoDaysAgo = new Date(now.getTime() - 2 * DAY_MS);
    const triageCutoff = new Date(now.getTime() - triageSlaHours * 3_600_000);

    const [taskAggRes, triageAggRes, enabledRules, breachedTasksRes, breachedTriageRes] = await Promise.all([
      sql<{
        overdue_tasks_count: number;
        overdue_2d_count: number;
        unassigned_urgent_tasks_count: number;
      }>`
        SELECT pg_catalog.count(*) FILTER (
                 WHERE t.due IS NOT NULL AND t.due < ${now}::timestamptz
               )::int AS overdue_tasks_count,
               pg_catalog.count(*) FILTER (
                 WHERE t.due IS NOT NULL AND t.due <= ${twoDaysAgo}::timestamptz
               )::int AS overdue_2d_count,
               pg_catalog.count(*) FILTER (
                 WHERE t.assignee_position_id IS NULL AND pt.priority = 'urgent'
               )::int AS unassigned_urgent_tasks_count
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ${project.id}::uuid
           AND t.status NOT IN ('done', 'cancelled')`.execute(ctx.trx),
      sql<{
        pending_triage_count: number;
        pending_triage_breaching_sla_count: number;
      }>`
        SELECT pg_catalog.count(*)::int AS pending_triage_count,
               pg_catalog.count(*) FILTER (
                 WHERE created_at < ${triageCutoff}::timestamptz
               )::int AS pending_triage_breaching_sla_count
          FROM ludy_projects.project_triage_item
         WHERE org_id = ${ctx.orgId}::uuid
           AND project_id = ${project.id}::uuid
           AND status = 'pending'`.execute(ctx.trx),
      ctx.trx
        .selectFrom('ludy_projects.project_automation_rule')
        .select(['trigger_event', 'actions'])
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('enabled', '=', true)
        .execute(),
      sql<{
        id: string;
        title: string;
        priority: string;
        created_at: Date | string;
        due: Date | string | null;
      }>`
        SELECT t.id,
               t.title,
               pt.priority,
               t.created_at,
               t.due
          FROM ludy_projects.project_task pt
          JOIN ludy_kernel.task t
            ON t.org_id = pt.org_id
           AND t.id = pt.task_id
         WHERE pt.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ${project.id}::uuid
           AND t.status NOT IN ('done', 'cancelled')
           AND (
             (t.due IS NOT NULL AND t.due < ${now}::timestamptz)
             OR (t.assignee_position_id IS NULL AND pt.priority = 'urgent')
           )
         ORDER BY CASE
                    WHEN t.due IS NOT NULL AND t.due < ${now}::timestamptz
                      THEN pg_catalog.floor(pg_catalog.date_part('epoch', ${now}::timestamptz - t.due) / 86400)::int
                    ELSE 0
                  END DESC,
                  CASE pt.priority
                    WHEN 'urgent' THEN 4
                    WHEN 'high' THEN 3
                    WHEN 'medium' THEN 2
                    WHEN 'low' THEN 1
                    ELSE 0
                  END DESC,
                  t.created_at ASC,
                  t.id ASC
         LIMIT ${PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX}`.execute(ctx.trx),
      sql<{
        id: string;
        title: string;
        priority: string;
        created_at: Date | string;
      }>`
        SELECT id,
               title,
               priority,
               created_at
          FROM ludy_projects.project_triage_item
         WHERE org_id = ${ctx.orgId}::uuid
           AND project_id = ${project.id}::uuid
           AND status = 'pending'
           AND created_at < ${triageCutoff}::timestamptz
         ORDER BY CASE priority
                    WHEN 'urgent' THEN 4
                    WHEN 'high' THEN 3
                    WHEN 'medium' THEN 2
                    WHEN 'low' THEN 1
                    ELSE 0
                  END DESC,
                  created_at ASC,
                  id ASC
         LIMIT ${PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX}`.execute(ctx.trx),
    ]);

    const taskAgg = taskAggRes.rows[0];
    const triageAgg = triageAggRes.rows[0];
    const activeSlaRulesCount = enabledRules.filter((r) => SLA_WATCHDOG_TRIGGER_EVENTS.has(r.trigger_event)).length;
    const hasCommsEscalationRule = enabledRules.some((r) =>
      asArray<ProjectAutomationAction>(r.actions).some((a) => a.type === 'post_comms_message'),
    );

    const breachedCandidates: ProjectAutomationSlaBreachedItem[] = [];
    for (const row of breachedTasksRes.rows) {
      const createdMs = new Date(row.created_at).getTime();
      const dueMs = row.due ? new Date(row.due).getTime() : null;
      const overdueDays = dueMs !== null && now.getTime() > dueMs ? Math.floor((now.getTime() - dueMs) / DAY_MS) : 0;
      const ageHours = Math.max(0, Math.floor((now.getTime() - createdMs) / 3_600_000));
      breachedCandidates.push({
        id: row.id,
        kind: 'task',
        title: row.title,
        priority: row.priority as ProjectTaskPriority,
        ageHours,
        overdueDays,
      });
    }
    for (const row of breachedTriageRes.rows) {
      const createdMs = new Date(row.created_at).getTime();
      const ageHours = Math.max(0, Math.floor((now.getTime() - createdMs) / 3_600_000));
      breachedCandidates.push({
        id: row.id,
        kind: 'triage',
        title: row.title,
        priority: row.priority as ProjectTaskPriority,
        ageHours,
        overdueDays: 0,
      });
    }

    breachedCandidates.sort((a, b) => {
      if (b.overdueDays !== a.overdueDays) return b.overdueDays - a.overdueDays;
      const pDiff = (PRIORITY_RANK[b.priority] ?? 0) - (PRIORITY_RANK[a.priority] ?? 0);
      if (pDiff !== 0) return pDiff;
      if (b.ageHours !== a.ageHours) return b.ageHours - a.ageHours;
      return a.id.localeCompare(b.id);
    });

    return {
      projectId: project.id,
      overdueTasksCount: Number(taskAgg?.overdue_tasks_count ?? 0),
      overdue2dCount: Number(taskAgg?.overdue_2d_count ?? 0),
      unassignedUrgentTasksCount: Number(taskAgg?.unassigned_urgent_tasks_count ?? 0),
      pendingTriageCount: Number(triageAgg?.pending_triage_count ?? 0),
      pendingTriageBreachingSlaCount: Number(triageAgg?.pending_triage_breaching_sla_count ?? 0),
      triageSlaHours,
      activeSlaRulesCount,
      hasCommsEscalationRule,
      breachedItems: breachedCandidates.slice(0, PROJECT_AUTOMATION_SLA_BREACHED_ITEMS_MAX),
    };
  },
});

export const projectAutomationQueries = [
  projectAutomationRulesList,
  projectAutomationRecommendations,
  projectAutomationRunsList,
  projectAutomationProposalsList,
  projectAutomationDraftSource,
  projectAutomationVySuggestSource,
  projectAutomationSimulate,
  projectAutomationSlaSummary,
];
