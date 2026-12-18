// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15A Slice 1 (Refs #7007; Wave 13 Slice 3 #6621, ADR-0066 D-3):
// Reusable ProjectAutomationStudio component powering both ProjectAutomationsDialog
// and the dedicated Automations project tab (Slice 2).
import { useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_AUTOMATION_ACTIONS_MAX,
  PROJECT_AUTOMATION_COMMS_MESSAGE_MAX,
  PROJECT_AUTOMATION_CONDITIONS_MAX,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX,
  PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN,
  PROJECT_AUTOMATION_GOAL_HEALTH_VALUES,
  PROJECT_AUTOMATION_RULES_ENABLED_MAX,
  PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX,
  PROJECT_AUTOMATION_RULE_NAME_MAX,
  PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX,
  PROJECT_AUTOMATION_SIMULATE_TASKS_MAX,
  PROJECT_AUTOMATION_TASK_STATUSES,
  PROJECT_AUTOMATION_TRIGGER_EVENTS,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  isProjectAutomationMeetingTrigger,
  isProjectAutomationProjectLevelTrigger,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectAutomationConditionField,
  type ProjectAutomationConditionOp,
  type ProjectAutomationNotifyTarget,
  type ProjectAutomationProposalView,
  type ProjectAutomationRuleDraft,
  type ProjectAutomationRuleView,
  type ProjectAutomationRunStatus,
  type ProjectAutomationRunView,
  type ProjectAutomationSimulateInput,
  type ProjectAutomationSimulateResult,
  type ProjectAutomationTriggerConfig,
  type ProjectAutomationTriggerEvent,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  AUTOMATION_RECIPE_CATEGORY_FILTERS,
  MEETING_ACTION_TYPE_OPTIONS,
  PROJECT_AUTOMATION_STARTER_TEMPLATES,
  PROJECT_LEVEL_ACTION_TYPE_OPTIONS,
  actionRowPatchForType,
  actionRowsForTrigger,
  actionTier,
  actionToDraftRow,
  buildStarterRuleInput,
  conditionOpsForField,
  conditionToDraftRow,
  createDefaultActionDraftRow,
  createDefaultActionDraftRowFor,
  createEmptyConditionDraftRow,
  draftRowToAction,
  draftRowToCondition,
  filterStarterTemplatesByCategory,
  formatAutomationRuleSentence,
  taskAssigneeOptions,
  type ActionDraftDefaults,
  type ActionDraftRow,
  type AutomationRecipeCategoryFilter,
  type AutomationRuleSentenceLookup,
  type BuilderActionType,
  type ConditionDraftRow,
  type StarterTemplateId,
} from '../lib/project-automation-templates.ts';
import { toast } from '../lib/toast.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { ProjectAutomationNlBar, type NlRuleDraftSource } from './project-automation-nl-bar.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';

export type AutomationsTab = 'rules' | 'proposals' | 'runs';
export type ProposalStatusFilter = 'pending' | 'approved' | 'rejected' | 'all';

const EDITABLE_PROPOSAL_ACTION_TYPES = new Set<ProjectAutomationProposalView['actionType']>([
  'draft_subtasks',
  'triage_suggest',
  'summarize_thread',
  'draft_release_notes',
  'draft_portal_reply',
]);

export function isProposalDraftEditable(actionType: ProjectAutomationProposalView['actionType']): boolean {
  return EDITABLE_PROPOSAL_ACTION_TYPES.has(actionType);
}

export interface ProposalDraftFormState {
  subtasksText: string;
  priority: ProjectTaskPriority;
  reason: string;
  summaryText: string;
  releaseTitle: string;
  releaseBodyMd: string;
  replyBody: string;
}

const TRIAGE_PRIORITY_OPTIONS: readonly ProjectTaskPriority[] = ['urgent', 'high', 'medium', 'low'];

export function proposalToDraftFormState(prop: ProjectAutomationProposalView): ProposalDraftFormState {
  const p = prop.payload;
  const subtasks = Array.isArray(p.subtaskTitles)
    ? p.subtaskTitles.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const rawPriority = typeof p.priority === 'string' && TRIAGE_PRIORITY_OPTIONS.includes(p.priority as ProjectTaskPriority)
    ? (p.priority as ProjectTaskPriority)
    : 'medium';
  return {
    subtasksText: subtasks.join('\n'),
    priority: rawPriority,
    reason: prop.reason ?? '',
    summaryText: typeof p.summaryText === 'string' ? p.summaryText : '',
    releaseTitle: typeof p.title === 'string' ? p.title : (prop.title ?? ''),
    releaseBodyMd: typeof p.bodyMd === 'string' ? p.bodyMd : '',
    replyBody: typeof p.replyBody === 'string' ? p.replyBody : '',
  };
}

export function buildProposalDraftUpdatePayload(
  prop: ProjectAutomationProposalView,
  draft: ProposalDraftFormState,
): { payload: Record<string, unknown>; title?: string | null; reason?: string | null } | null {
  const p = prop.payload;
  const effectiveTaskId = prop.taskId ?? (typeof p.taskId === 'string' ? p.taskId : undefined);
  const feedbackId = typeof p.feedbackId === 'string' ? p.feedbackId : undefined;
  const portalLinkId = typeof p.portalLinkId === 'string' ? p.portalLinkId : undefined;

  switch (prop.actionType) {
    case 'draft_subtasks': {
      const subtaskTitles = draft.subtasksText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (subtaskTitles.length === 0) return null;
      return {
        payload: {
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          subtaskTitles,
        },
      };
    }
    case 'triage_suggest': {
      const triageItemId = typeof p.triageItemId === 'string' ? p.triageItemId : undefined;
      const issueType = typeof p.issueType === 'string' ? p.issueType : undefined;
      const labelIds = Array.isArray(p.labelIds)
        ? p.labelIds.filter((id): id is string => typeof id === 'string')
        : undefined;
      return {
        reason: draft.reason.trim() || null,
        payload: {
          ...(triageItemId ? { triageItemId } : {}),
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          priority: draft.priority,
          ...(issueType ? { issueType } : {}),
          ...(labelIds ? { labelIds } : {}),
        },
      };
    }
    case 'summarize_thread': {
      const summaryText = draft.summaryText.trim();
      if (!summaryText) return null;
      return {
        payload: {
          ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
          summaryText,
        },
      };
    }
    case 'draft_release_notes': {
      const releaseTitle = draft.releaseTitle.trim();
      const bodyMd = draft.releaseBodyMd.trim();
      if (!releaseTitle || !bodyMd) return null;
      return {
        title: releaseTitle,
        payload: {
          ...(portalLinkId ? { portalLinkId } : {}),
          title: releaseTitle,
          bodyMd,
        },
      };
    }
    case 'draft_portal_reply': {
      const replyBody = draft.replyBody.trim();
      if (!replyBody) return null;
      return {
        payload: {
          ...(feedbackId ? { feedbackId } : {}),
          ...(portalLinkId ? { portalLinkId } : {}),
          replyBody,
        },
      };
    }
    default:
      return null;
  }
}

export interface ProjectAutomationMemberOption {
  userId: string;
  displayName?: string | null;
  email?: string | null;
  // Whether the member holds a position (a seat): a rule cannot assign a task to one who does not. Unknown when absent.
  hasPosition?: boolean;
}

export interface ProjectAutomationCycleOption {
  id: string;
  name: string;
  status: string;
}

export interface ProjectAutomationStudioProps {
  orgSlug?: string | undefined;
  projectId: string;
  canManage: boolean;
  canWrite: boolean;
  columns: readonly ProjectColumn[];
  labels: readonly ProjectLabel[];
  members: readonly ProjectAutomationMemberOption[];
  cycles: readonly ProjectAutomationCycleOption[];
  customFields: readonly ProjectCustomField[];
  milestones: readonly ProjectMilestone[];
  initialTab?: AutomationsTab | undefined;
  initialProposalFilter?: ProposalStatusFilter | undefined;
  initialEditingProposalId?: string | undefined;
  initialVyDraft?: ProjectAutomationRuleDraft | null | undefined;
  initialDryRunResult?: ProjectAutomationSimulateResult | null | undefined;
  initialDryRunLabel?: string | null | undefined;
  enabled?: boolean | undefined;
  showSummaryHeader?: boolean | undefined;
}

const CONDITION_FIELD_OPTIONS: readonly ProjectAutomationConditionField[] = [
  'status',
  'priority',
  'column_id',
  'assignee_user_id',
  'label_id',
  'cycle_id',
  'milestone_id',
  'issue_type',
  'overdue_days',
  'custom_field',
];

const ACTION_TYPE_OPTIONS: readonly BuilderActionType[] = [
  'set_priority',
  'set_status',
  'set_column',
  'assign_member',
  'add_label',
  'remove_label',
  'set_custom_field',
  'move_to_next_cycle',
  'create_task',
  'create_subtasks_from_template',
  'notify_member',
  'emit_webhook',
  'post_comms_message',
  'wake_mcp_agent',
  'vy_triage_suggest',
  'vy_summarize_thread',
  'vy_draft_subtasks',
  'vy_draft_release_notes',
  'vy_draft_portal_reply',
];

function isKnownActionType(type: string): type is BuilderActionType {
  return ACTION_TYPE_OPTIONS.includes(type as BuilderActionType) || MEETING_ACTION_TYPE_OPTIONS.includes(type as BuilderActionType);
}

function invalidateAutomationQueries(): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
}

export function ruleEnabledLimitReached(rules: readonly ProjectAutomationRuleView[]): boolean {
  return rules.filter((r) => r.enabled).length >= PROJECT_AUTOMATION_RULES_ENABLED_MAX;
}

export function canSubmitDraftedAutomationRule(draft: ProjectAutomationRuleDraft | null): boolean {
  if (!draft) return false;
  return draft.name.trim().length > 0 && draft.actions.length > 0 && draft.tainted === true;
}

function badgeVariantForRunStatus(status: ProjectAutomationRunView['status']): 'success' | 'warning' | 'secondary' | 'destructive' {
  switch (status) {
    case 'applied':
      return 'success';
    case 'deferred_locked':
      return 'warning';
    case 'failed':
      return 'destructive';
    case 'skipped':
      return 'secondary';
  }
}

function badgeVariantForProposalStatus(
  status: ProjectAutomationProposalView['status'],
): 'proposal' | 'success' | 'destructive' | 'secondary' {
  switch (status) {
    case 'pending':
      return 'proposal';
    case 'approved':
      return 'success';
    case 'rejected':
      return 'destructive';
    case 'expired':
      return 'secondary';
  }
}

export function formatProposalPayloadPreview(proposal: ProjectAutomationProposalView): string[] {
  const p = proposal.payload;
  const lines: string[] = [];
  if (typeof p.summaryText === 'string' && p.summaryText.trim()) lines.push(p.summaryText);
  if (typeof p.replyBody === 'string' && p.replyBody.trim()) lines.push(p.replyBody);
  if (typeof p.bodyMd === 'string' && p.bodyMd.trim()) lines.push(p.bodyMd);
  if (Array.isArray(p.subtaskTitles) && p.subtaskTitles.length > 0) {
    lines.push(...p.subtaskTitles.filter((s): s is string => typeof s === 'string'));
  }
  if (typeof p.priority === 'string') lines.push(`Priority: ${p.priority}`);
  if (typeof p.issueType === 'string') lines.push(`Type: ${p.issueType}`);
  if (typeof p.due === 'string') lines.push(`Due: ${p.due}`);
  if (Array.isArray(p.taskIds)) lines.push(`Tasks: ${String(p.taskIds.length)}`);
  return lines;
}

function triggerTranslation(
  t: ReturnType<typeof useTranslations<'projects'>>,
  event: ProjectAutomationTriggerEvent,
): string {
  switch (event) {
    case 'task.created':
      return t('automations.triggers.task_created');
    case 'task.status_changed':
      return t('automations.triggers.task_status_changed');
    case 'task.priority_changed':
      return t('automations.triggers.task_priority_changed');
    case 'task.subtasks_all_done':
      return t('automations.triggers.task_subtasks_all_done');
    case 'github.pr_merged':
      return t('automations.triggers.github_pr_merged');
    case 'triage.received':
      return t('automations.triggers.triage_received');
    case 'cycle.completed':
      return t('automations.triggers.cycle_completed');
    case 'task.overdue':
      return t('automations.triggers.task_overdue');
    case 'task.due_soon':
      return t('automations.triggers.task_due_soon');
    case 'custom_field.changed':
      return t('automations.triggers.custom_field_changed');
    case 'meeting.minutes_published':
      return t('automations.triggers.meeting_minutes_published');
    case 'meeting.action_item_overdue':
      return t('automations.triggers.meeting_action_item_overdue');
    case 'goal.health_changed':
      return t('automations.triggers.goal_health_changed');
    case 'cycle.started':
      return t('automations.triggers.cycle_started');
    case 'milestone.completed':
      return t('automations.triggers.milestone_completed');
    case 'budget.threshold_crossed':
      return t('automations.triggers.budget_threshold_crossed');
  }
}

const DUE_SOON_DAYS_OPTIONS = Array.from(
  { length: PROJECT_AUTOMATION_DUE_SOON_DAYS_MAX - PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN + 1 },
  (_, index) => PROJECT_AUTOMATION_DUE_SOON_DAYS_MIN + index,
);

function buildBuilderTriggerConfig(
  triggerEvent: ProjectAutomationTriggerEvent,
  daysBefore: number,
  fieldId: string,
): ProjectAutomationTriggerConfig | undefined {
  if (triggerEvent === 'task.due_soon') {
    return { daysBefore };
  }
  if (triggerEvent === 'custom_field.changed') {
    return fieldId ? { fieldId } : {};
  }
  return undefined;
}

export function ProjectAutomationStudio({
  orgSlug,
  projectId,
  canManage,
  canWrite,
  columns,
  labels,
  members,
  cycles,
  customFields,
  milestones,
  initialTab = 'rules',
  initialProposalFilter = 'all',
  initialEditingProposalId,
  initialVyDraft = null,
  initialDryRunResult = null,
  initialDryRunLabel = null,
  enabled = true,
  showSummaryHeader = false,
}: ProjectAutomationStudioProps) {
  const t = useTranslations('projects');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const formId = useId();
  const rowSeq = useRef(1);
  const nextRowId = (prefix: string) => {
    rowSeq.current += 1;
    return `${prefix}-${String(rowSeq.current)}`;
  };

  const actionDefaults: ActionDraftDefaults = {
    columnId: columns[0]?.id ?? '',
    labelId: labels[0]?.id ?? '',
    userId: members[0]?.userId ?? '',
    customFieldId: customFields[0]?.id ?? '',
  };

  const [tab, setTab] = useState<AutomationsTab>(initialTab);
  const [formError, setFormError] = useState<string | null>(null);

  // Vy NL rule drafter state
  const [vyPrompt, setVyPrompt] = useState('');
  const [vyAiNotice, setVyAiNotice] = useState<string | null>(null);
  const [vyDraft, setVyDraft] = useState<ProjectAutomationRuleDraft | null>(initialVyDraft);
  const [vyDraftSource, setVyDraftSource] = useState<NlRuleDraftSource | null>(initialVyDraft ? 'ai' : null);

  // Visual multi-condition / multi-action builder & edit state
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [builderAiDrafted, setBuilderAiDrafted] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [triggerEvent, setTriggerEvent] = useState<ProjectAutomationTriggerEvent>('task.created');
  const [triggerConfigDaysBefore, setTriggerConfigDaysBefore] = useState<number>(PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT);
  const [triggerConfigFieldId, setTriggerConfigFieldId] = useState<string>('');
  const [conditionRows, setConditionRows] = useState<ConditionDraftRow[]>(() => [
    createEmptyConditionDraftRow('cond-0', customFields[0]?.id ?? ''),
  ]);
  const [actionRows, setActionRows] = useState<ActionDraftRow[]>(() => [
    createDefaultActionDraftRow('act-0', actionDefaults),
  ]);
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});
  const [proposalStatusFilter, setProposalStatusFilter] = useState<ProposalStatusFilter>(initialProposalFilter);
  const [editingProposalId, setEditingProposalId] = useState<string | null>(initialEditingProposalId ?? null);
  const [proposalDraftForm, setProposalDraftForm] = useState<ProposalDraftFormState | null>(null);
  const [draftFormError, setDraftFormError] = useState<string | null>(null);
  const [hydratingProposalId, setHydratingProposalId] = useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = useState<ProjectAutomationSimulateResult | null>(initialDryRunResult);
  const [dryRunLabel, setDryRunLabel] = useState<string | null>(initialDryRunLabel);
  const [dryRunFromMeeting, setDryRunFromMeeting] = useState(false);

  // Wave 15E Slice 2: rule search + run inspector filters & expandable detail state
  const [ruleSearch, setRuleSearch] = useState('');
  const [runRuleFilter, setRunRuleFilter] = useState<string>('all');
  const [runStatusFilter, setRunStatusFilter] = useState<'all' | ProjectAutomationRunStatus>('all');
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({});
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);

  // Wave 18C Slice 2: categorized SME recipe filter + roving tabIndex refs
  const [recipeCategory, setRecipeCategory] = useState<AutomationRecipeCategoryFilter>('all');
  const recipeCategoryTabRefs = useRef<Partial<Record<AutomationRecipeCategoryFilter, HTMLElement | null>>>({});

  const ruleSentenceLookup: AutomationRuleSentenceLookup = useMemo(
    () => ({
      columns,
      labels,
      members,
      cycles,
      milestones,
      customFields,
    }),
    [columns, labels, members, cycles, milestones, customFields],
  );

  const visibleRecipes = useMemo(() => filterStarterTemplatesByCategory(recipeCategory), [recipeCategory]);
  const visibleRecipeCards = useMemo(
    () =>
      visibleRecipes.map((tpl) => {
        const recipeInput = buildStarterRuleInput(tpl.id, {
          projectId,
          locale,
          columns,
          labels,
        });
        return {
          tpl,
          sentence: formatAutomationRuleSentence(recipeInput, ruleSentenceLookup, locale),
        };
      }),
    [visibleRecipes, projectId, locale, columns, labels, ruleSentenceLookup],
  );

  const handleRecipeCategoryKeyDown = (event: KeyboardEvent<HTMLElement>, currentIndex: number) => {
    const total = AUTOMATION_RECIPE_CATEGORY_FILTERS.length;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % total;
    } else if (event.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + total) % total;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = total - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const nextCategory = AUTOMATION_RECIPE_CATEGORY_FILTERS[nextIndex]!;
    setRecipeCategory(nextCategory);
    recipeCategoryTabRefs.current[nextCategory]?.focus();
  };

  const rulesQuery = useQuery({
    ...orpc.projects.automations.rulesList.queryOptions({ input: { projectId } }),
    enabled,
  });
  const recommendationsQuery = useQuery({
    ...orpc.projects.automations.recommendations.queryOptions({ input: { projectId } }),
    enabled,
  });
  const slaSummaryQuery = useQuery({
    ...orpc.projects.automationSlaSummary.queryOptions({ input: { projectId } }),
    enabled,
  });
  const proposalsListInput =
    proposalStatusFilter === 'all'
      ? { projectId, limit: 100 }
      : { projectId, status: proposalStatusFilter, limit: 100 };
  const proposalsQuery = useQuery({
    ...orpc.projects.automations.proposalsList.queryOptions({ input: proposalsListInput }),
    enabled,
  });
  const runsListInput = {
    projectId,
    ...(runRuleFilter !== 'all' ? { ruleId: runRuleFilter } : {}),
    ...(runStatusFilter !== 'all' ? { status: runStatusFilter } : {}),
    limit: 100,
  };
  const runsQuery = useQuery({
    ...orpc.projects.automations.runsList.queryOptions({ input: runsListInput }),
    enabled,
  });

  const rules = rulesQuery.data?.rules ?? [];
  const recommendations = recommendationsQuery.data?.recommendations ?? [];
  const proposals = proposalsQuery.data?.proposals ?? [];
  const runs = runsQuery.data?.runs ?? [];
  const enabledCount = rulesQuery.data?.enabledCount ?? rules.filter((r) => r.enabled).length;
  const maxRules = rulesQuery.data?.maxRules ?? PROJECT_AUTOMATION_RULES_ENABLED_MAX;
  const pendingCount = proposals.filter((p) => p.status === 'pending').length;
  const atLimit = ruleEnabledLimitReached(rules);

  const slaOverdueCount = Number(slaSummaryQuery.data?.overdueTasksCount ?? 0);
  const slaUnassignedUrgentCount = Number(slaSummaryQuery.data?.unassignedUrgentTasksCount ?? 0);
  const slaTriageBreachCount = Number(slaSummaryQuery.data?.pendingTriageBreachingSlaCount ?? 0);
  const slaTriageHours = Number(slaSummaryQuery.data?.triageSlaHours ?? 4);
  const hasSlaBreach =
    Number.isFinite(slaOverdueCount) &&
    Number.isFinite(slaUnassignedUrgentCount) &&
    Number.isFinite(slaTriageBreachCount) &&
    slaOverdueCount + slaUnassignedUrgentCount + slaTriageBreachCount > 0;
  const slaRecommendedRecipeId: StarterTemplateId =
    slaOverdueCount > 0
      ? 'overdue_2d_escalate'
      : slaUnassignedUrgentCount > 0
        ? 'urgent_unassigned_alert'
        : 'triage_sla_alert';

  const normalizedRuleSearch = ruleSearch.trim().toLowerCase();
  const filteredRules = normalizedRuleSearch
    ? rules.filter((rule) => {
        const triggerText = triggerTranslation(t, rule.triggerEvent).toLowerCase();
        const plainSentence = formatAutomationRuleSentence(rule, ruleSentenceLookup, locale).fullSentence.toLowerCase();
        return (
          rule.name.toLowerCase().includes(normalizedRuleSearch) ||
          (rule.description?.toLowerCase().includes(normalizedRuleSearch) ?? false) ||
          triggerText.includes(normalizedRuleSearch) ||
          plainSentence.includes(normalizedRuleSearch)
        );
      })
    : rules;
  const ruleNameLookup = new Map(rules.map((r) => [r.id, r.name]));

  const isMeetingRule = isProjectAutomationMeetingTrigger(triggerEvent);
  const isProjectLevelRule = isProjectAutomationProjectLevelTrigger(triggerEvent);
  const isGoalHealthRule = triggerEvent === 'goal.health_changed';
  const hasNoConditions = isMeetingRule || (isProjectLevelRule && !isGoalHealthRule);
  const liveBuilderSentence = useMemo(() => {
    const liveConditions: ProjectAutomationCondition[] = [];
    if (!hasNoConditions) {
      for (const row of conditionRows.slice(0, PROJECT_AUTOMATION_CONDITIONS_MAX)) {
        const built = draftRowToCondition(row);
        if (built) liveConditions.push(built);
      }
    }
    const liveActions: ProjectAutomationAction[] = [];
    for (const row of actionRows.slice(0, PROJECT_AUTOMATION_ACTIONS_MAX)) {
      const built = draftRowToAction(row);
      if (built) liveActions.push(built);
    }
    const activeTriggerConfig = buildBuilderTriggerConfig(
      triggerEvent,
      triggerConfigDaysBefore,
      triggerConfigFieldId,
    );
    return formatAutomationRuleSentence(
      {
        triggerEvent,
        ...(activeTriggerConfig ? { triggerConfig: activeTriggerConfig } : {}),
        conditions: liveConditions,
        actions: liveActions,
      },
      ruleSentenceLookup,
      locale,
    );
  }, [triggerEvent, triggerConfigDaysBefore, triggerConfigFieldId, hasNoConditions, conditionRows, actionRows, ruleSentenceLookup, locale]);
  const conditionFieldOptions: readonly ProjectAutomationConditionField[] = isGoalHealthRule
    ? ['goal_health']
    : CONDITION_FIELD_OPTIONS;
  const disallowWakeForTrigger = triggerEvent === 'task.due_soon' || triggerEvent === 'custom_field.changed';
  const actionTypeOptions = isMeetingRule
    ? MEETING_ACTION_TYPE_OPTIONS
    : isProjectLevelRule
      ? PROJECT_LEVEL_ACTION_TYPE_OPTIONS
      : disallowWakeForTrigger
        ? ACTION_TYPE_OPTIONS.filter((opt) => opt !== 'wake_mcp_agent')
        : ACTION_TYPE_OPTIONS;

  const clearStaleNlPreview = () => {
    if (vyDraft !== null) {
      setVyDraft(null);
      setVyDraftSource(null);
    }
  };

  // Switching trigger categories drops what the new event cannot hold: conditions for meeting/cycle/milestone rules, task-only conditions on goal rules, and unsupported actions.
  const handleTriggerChange = (next: ProjectAutomationTriggerEvent) => {
    clearStaleNlPreview();
    setTriggerEvent(next);
    if (next !== 'task.due_soon') {
      setTriggerConfigDaysBefore(PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT);
    }
    if (next !== 'custom_field.changed') {
      setTriggerConfigFieldId('');
    }
    const toMeeting = isProjectAutomationMeetingTrigger(next);
    const toProjectLevel = isProjectAutomationProjectLevelTrigger(next);
    const toGoalHealth = next === 'goal.health_changed';
    if (toMeeting) {
      setConditionRows([]);
    } else if (toProjectLevel && !toGoalHealth) {
      setConditionRows([]);
    } else if (toGoalHealth) {
      setConditionRows((prev) => {
        const kept = prev.filter((row) => row.field === 'goal_health');
        return kept.length > 0
          ? kept
          : [{ id: nextRowId('cond'), field: 'goal_health', op: 'eq', value: 'at_risk', customFieldId: '' }];
      });
    } else if (isMeetingRule || isProjectLevelRule) {
      setConditionRows([createEmptyConditionDraftRow(nextRowId('cond'), customFields[0]?.id ?? '')]);
    }
    const toNoWakeTask = next === 'task.due_soon' || next === 'custom_field.changed';
    const wasNoWakeTask = triggerEvent === 'task.due_soon' || triggerEvent === 'custom_field.changed';
    if (
      toMeeting !== isMeetingRule ||
      toProjectLevel !== isProjectLevelRule ||
      toNoWakeTask !== wasNoWakeTask ||
      next === 'budget.threshold_crossed'
    ) {
      setActionRows((prev) =>
        actionRowsForTrigger(next, prev, () => createDefaultActionDraftRowFor(next, nextRowId('act'), actionDefaults)).map(
          (row) =>
            next === 'budget.threshold_crossed' &&
            row.type === 'notify_member' &&
            (row.notifyTarget === 'assignee' || row.notifyTarget === 'creator')
              ? { ...row, notifyTarget: 'project_owner' }
              : row,
        ),
      );
    }
  };

  const resetBuilder = () => {
    setEditingRuleId(null);
    setBuilderAiDrafted(false);
    setName('');
    setDescription('');
    setTriggerEvent('task.created');
    setTriggerConfigDaysBefore(PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT);
    setTriggerConfigFieldId('');
    setConditionRows([createEmptyConditionDraftRow(nextRowId('cond'), customFields[0]?.id ?? '')]);
    setActionRows([createDefaultActionDraftRow(nextRowId('act'), actionDefaults)]);
    setFormError(null);
  };

  const createRule = useMutation(
    orpc.projects.automations.ruleCreate.mutationOptions({
      onSuccess: () => {
        resetBuilder();
        setVyDraft(null);
        setVyDraftSource(null);
        setVyPrompt('');
        void invalidateAutomationQueries();
      },
    }),
  );

  const updateRule = useMutation(
    orpc.projects.automations.ruleUpdate.mutationOptions({
      onSuccess: () => {
        void invalidateAutomationQueries();
      },
    }),
  );

  const deleteRule = useMutation(
    orpc.projects.automations.ruleDelete.mutationOptions({
      onSuccess: (_data, variables) => {
        if (editingRuleId && variables.ruleId === editingRuleId) {
          resetBuilder();
        }
        void invalidateAutomationQueries();
      },
    }),
  );

  const retryRun = useMutation(
    orpc.projects.automations.runRetry.mutationOptions({
      onSuccess: () => {
        void invalidateAutomationQueries();
      },
      onSettled: () => {
        setRetryingRunId(null);
      },
    }),
  );

  const draftWithVy = useMutation({
    mutationFn: (prompt: string) =>
      orpc.projects.automations.draftRule.call({
        projectId,
        prompt,
        language: locale,
      }),
    onSuccess: (res) => {
      if (res.draft) {
        const source: NlRuleDraftSource = res.ai === 'used' ? 'ai' : 'deterministic';
        setVyDraft(res.draft);
        setVyDraftSource(source);
        setVyAiNotice(null);
        loadIntoBuilder({
          ruleId: null,
          name: res.draft.name,
          description: res.draft.description,
          triggerEvent: res.draft.triggerEvent,
          triggerConfig: res.draft.triggerConfig,
          conditions: res.draft.conditions,
          actions: res.draft.actions,
          aiDrafted: source === 'ai',
        });
      } else {
        setVyDraft(null);
        setVyDraftSource(null);
        if (res.ai === 'busy' || res.ai === 'empty' || res.ai === 'refused') {
          setVyAiNotice(t(`automations.vyDraft.aiState.${res.ai}`));
        } else if (res.ai !== 'used') {
          setVyAiNotice(t('automations.vyDraft.deterministicNoMatch'));
        }
      }
    },
    onError: (err) => {
      setVyAiNotice(errorMessage(err));
    },
  });

  const approveProposal = useMutation(
    orpc.projects.automations.proposalApprove.mutationOptions({
      onSuccess: () => {
        toast(t('automations.proposals.approvedToast'), 'success');
        void invalidateAutomationQueries();
      },
    }),
  );

  const rejectProposal = useMutation(
    orpc.projects.automations.proposalReject.mutationOptions({
      onSuccess: () => {
        toast(t('automations.proposals.rejectedToast'), 'success');
        void invalidateAutomationQueries();
      },
    }),
  );

  const updateProposalDraft = useMutation(
    orpc.projects.automations.proposalUpdateDraft.mutationOptions({
      onSuccess: () => {
        setEditingProposalId(null);
        setProposalDraftForm(null);
        setDraftFormError(null);
        toast(t('automations.proposals.draftSavedToast'), 'success');
        void invalidateAutomationQueries();
      },
      onError: (err) => {
        setDraftFormError(errorMessage(err));
      },
    }),
  );

  const hydrateProposalVy = useMutation({
    mutationFn: (proposalId: string) =>
      orpc.projects.automations.proposalHydrateVy.call({
        projectId,
        proposalId,
        locale,
      }),
    onMutate: (proposalId) => {
      setHydratingProposalId(proposalId);
      setDraftFormError(null);
    },
    onSuccess: (res) => {
      toast(
        res.usedAi ? t('automations.proposals.hydratedAiToast') : t('automations.proposals.hydratedFallbackToast'),
        'success',
      );
      void invalidateAutomationQueries();
    },
    onError: (err) => {
      setDraftFormError(errorMessage(err));
    },
    onSettled: () => {
      setHydratingProposalId(null);
    },
  });

  const openProposalDraftEditor = (prop: ProjectAutomationProposalView) => {
    setEditingProposalId(prop.id);
    setProposalDraftForm(proposalToDraftFormState(prop));
    setDraftFormError(null);
  };

  const handleSaveProposalDraft = (prop: ProjectAutomationProposalView) => {
    const activeForm = proposalDraftForm ?? proposalToDraftFormState(prop);
    const built = buildProposalDraftUpdatePayload(prop, activeForm);
    if (!built) {
      setDraftFormError(t('automations.proposals.editor.invalidDraftError'));
      return;
    }
    setDraftFormError(null);
    updateProposalDraft.mutate({
      projectId,
      proposalId: prop.id,
      ...(built.title !== undefined ? { title: built.title } : {}),
      ...(built.reason !== undefined ? { reason: built.reason } : {}),
      payload: built.payload,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const draftReleaseNotesMutation = useMutation({
    mutationFn: () =>
      orpc.projects.automations.vySuggest.call({
        projectId,
        actionType: 'draft_release_notes',
        language: locale,
        saveProposal: true,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (res) => {
      if (res.ai === 'used' && res.savedProposal) {
        toast(t('automations.vyAssist.savedToast'), 'success');
        void invalidateAutomationQueries();
      } else if (res.ai !== 'used') {
        toast(t(`automations.vyDraft.aiState.${res.ai}`), 'error');
      }
    },
  });

  const simulateRule = useMutation({
    mutationFn: (input: ProjectAutomationSimulateInput) => orpc.projects.automations.simulate.call(input),
    onSuccess: (res, variables) => {
      setDryRunFromMeeting(isProjectAutomationMeetingTrigger(variables.triggerEvent));
      setDryRunResult(res);
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const loadIntoBuilder = (payload: {
    ruleId: string | null;
    name: string;
    description: string | null | undefined;
    triggerEvent: ProjectAutomationTriggerEvent;
    triggerConfig?: ProjectAutomationTriggerConfig | undefined;
    conditions: readonly ProjectAutomationCondition[];
    actions: readonly ProjectAutomationAction[];
    aiDrafted: boolean;
  }) => {
    setEditingRuleId(payload.ruleId);
    setBuilderAiDrafted(payload.aiDrafted);
    setName(payload.name.slice(0, PROJECT_AUTOMATION_RULE_NAME_MAX));
    setDescription((payload.description ?? '').slice(0, PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX));
    setTriggerEvent(payload.triggerEvent);
    setTriggerConfigDaysBefore(payload.triggerConfig?.daysBefore ?? PROJECT_AUTOMATION_DUE_SOON_DAYS_DEFAULT);
    setTriggerConfigFieldId(payload.triggerConfig?.fieldId ?? '');
    setConditionRows(
      payload.conditions.length > 0
        ? payload.conditions.slice(0, PROJECT_AUTOMATION_CONDITIONS_MAX).map((c) => conditionToDraftRow(c, nextRowId('cond')))
        : [createEmptyConditionDraftRow(nextRowId('cond'), customFields[0]?.id ?? '')],
    );
    setActionRows(
      payload.actions.length > 0
        ? payload.actions.slice(0, PROJECT_AUTOMATION_ACTIONS_MAX).map((a) => actionToDraftRow(a, nextRowId('act'), actionDefaults))
        : [createDefaultActionDraftRowFor(payload.triggerEvent, nextRowId('act'), actionDefaults)],
    );
    setFormError(null);
  };

  const handleInstallTemplate = (templateId: StarterTemplateId) => {
    if (atLimit || createRule.isPending) return;
    const payload = buildStarterRuleInput(templateId, {
      projectId,
      locale,
      enabled: !atLimit,
      columns,
      labels,
    });
    createRule.mutate(
      {
        ...payload,
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => {
          toast(t('automations.templates.installedToast'), 'success');
        },
      },
    );
  };

  const handleCustomizeTemplate = (templateId: StarterTemplateId) => {
    const payload = buildStarterRuleInput(templateId, {
      projectId,
      locale,
      enabled: !atLimit,
      columns,
      labels,
    });
    loadIntoBuilder({
      ruleId: null,
      name: payload.name,
      description: payload.description,
      triggerEvent: payload.triggerEvent,
      triggerConfig: payload.triggerConfig,
      conditions: payload.conditions ?? [],
      actions: payload.actions,
      aiDrafted: false,
    });
  };

  const handleLoadVyDraftIntoBuilder = () => {
    if (!vyDraft) return;
    loadIntoBuilder({
      ruleId: null,
      name: vyDraft.name,
      description: vyDraft.description,
      triggerEvent: vyDraft.triggerEvent,
      triggerConfig: vyDraft.triggerConfig,
      conditions: vyDraft.conditions,
      actions: vyDraft.actions,
      aiDrafted: vyDraftSource !== 'deterministic',
    });
    setVyDraft(null);
    setVyDraftSource(null);
  };

  const handleEditRule = (rule: ProjectAutomationRuleView) => {
    loadIntoBuilder({
      ruleId: rule.id,
      name: rule.name,
      description: rule.description,
      triggerEvent: rule.triggerEvent,
      triggerConfig: rule.triggerConfig,
      conditions: rule.conditions,
      actions: rule.actions,
      aiDrafted: rule.aiDrafted,
    });
  };

  const handleCloneRule = (rule: ProjectAutomationRuleView) => {
    const suffix = t('automations.ruleList.cloneSuffix');
    const clonedName = `${rule.name} ${suffix}`.slice(0, PROJECT_AUTOMATION_RULE_NAME_MAX);
    createRule.mutate({
      projectId,
      name: clonedName,
      description: rule.description,
      triggerEvent: rule.triggerEvent,
      ...(rule.triggerConfig ? { triggerConfig: rule.triggerConfig } : {}),
      conditions: rule.conditions,
      actions: rule.actions,
      enabled: atLimit ? false : rule.enabled,
      aiDrafted: rule.aiDrafted,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const updateConditionRow = (id: string, patch: Partial<ConditionDraftRow>) => {
    clearStaleNlPreview();
    setConditionRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const updateActionRow = (id: string, patch: Partial<ActionDraftRow>) => {
    clearStaleNlPreview();
    setActionRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const moveActionRow = (index: number, delta: -1 | 1) => {
    clearStaleNlPreview();
    setActionRows((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
  };

  const buildDraftPayload = (): {
    conditions: ProjectAutomationCondition[];
    actions: ProjectAutomationAction[];
  } | null => {
    const builtActions: ProjectAutomationAction[] = [];
    for (const row of actionRows.slice(0, PROJECT_AUTOMATION_ACTIONS_MAX)) {
      const built = draftRowToAction(row);
      if (!built) {
        if (row.type === 'emit_webhook') {
          setFormError(t('automations.form.webhookUrlPlaceholder'));
        } else if (row.type === 'post_comms_message') {
          setFormError(t('automations.form.commsMessageError'));
        } else {
          setFormError(t('automations.form.invalidActionError'));
        }
        return null;
      }
      builtActions.push(built);
    }
    if (builtActions.length === 0) {
      setFormError(t('automations.form.invalidActionError'));
      return null;
    }

    const conditions: ProjectAutomationCondition[] = [];
    for (const row of hasNoConditions ? [] : conditionRows.slice(0, PROJECT_AUTOMATION_CONDITIONS_MAX)) {
      const built = draftRowToCondition(row);
      if (built) {
        conditions.push(built);
      }
    }
    return { conditions, actions: builtActions };
  };

  const handleDryRunBuilder = () => {
    setFormError(null);
    const built = buildDraftPayload();
    if (!built) return;
    const triggerConfig = buildBuilderTriggerConfig(triggerEvent, triggerConfigDaysBefore, triggerConfigFieldId);
    setDryRunLabel(name.trim() || t('automations.dryRun.builderLabel'));
    simulateRule.mutate({
      projectId,
      triggerEvent,
      ...(triggerConfig && Object.keys(triggerConfig).length > 0 ? { triggerConfig } : {}),
      conditions: built.conditions,
      actions: built.actions,
    });
  };

  const handleDryRunExistingRule = (rule: ProjectAutomationRuleView) => {
    setFormError(null);
    setDryRunLabel(rule.name);
    simulateRule.mutate({
      projectId,
      triggerEvent: rule.triggerEvent,
      ...(rule.triggerConfig ? { triggerConfig: rule.triggerConfig } : {}),
      conditions: rule.conditions,
      actions: rule.actions,
    });
  };

  const handleSubmitRule = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (!trimmedName) return;

    const built = buildDraftPayload();
    if (!built) return;
    const { conditions, actions: builtActions } = built;
    const triggerConfig = buildBuilderTriggerConfig(triggerEvent, triggerConfigDaysBefore, triggerConfigFieldId);

    if (editingRuleId) {
      updateRule.mutate(
        {
          projectId,
          ruleId: editingRuleId,
          name: trimmedName,
          description: description.trim() || null,
          triggerEvent,
          triggerConfig: triggerConfig ?? {},
          conditions,
          actions: builtActions,
          idempotencyKey: crypto.randomUUID(),
        },
        {
          onSuccess: () => {
            resetBuilder();
            toast(t('automations.form.updatedToast'), 'success');
          },
        },
      );
      return;
    }

    createRule.mutate({
      projectId,
      name: trimmedName,
      description: description.trim() || null,
      triggerEvent,
      ...(triggerConfig && Object.keys(triggerConfig).length > 0 ? { triggerConfig } : {}),
      conditions,
      actions: builtActions,
      enabled: !atLimit,
      aiDrafted: builderAiDrafted,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveVyDraft = () => {
    if (!canSubmitDraftedAutomationRule(vyDraft) || !vyDraft) return;
    createRule.mutate({
      projectId,
      name: vyDraft.name.slice(0, PROJECT_AUTOMATION_RULE_NAME_MAX),
      description: vyDraft.description?.slice(0, PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX) ?? null,
      triggerEvent: vyDraft.triggerEvent,
      ...(vyDraft.triggerConfig ? { triggerConfig: vyDraft.triggerConfig } : {}),
      conditions: vyDraft.conditions,
      actions: vyDraft.actions,
      enabled: !atLimit,
      aiDrafted: vyDraftSource !== 'deterministic',
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const busyError =
    formError ||
    ((createRule.error ??
      updateRule.error ??
      deleteRule.error ??
      retryRun.error ??
      approveProposal.error ??
      rejectProposal.error ??
      rulesQuery.error)
      ? errorMessage(
          createRule.error ??
            updateRule.error ??
            deleteRule.error ??
            retryRun.error ??
            approveProposal.error ??
            rejectProposal.error ??
            rulesQuery.error,
        )
      : null);

  return (
    <div className="space-y-4" data-testid="project-automation-studio">
      {showSummaryHeader && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold text-foreground">
              <ProjectIcon name="repeat" className="size-4" />
              <span>{t('automations.dialogTitle')}</span>
            </h2>
            <p className="text-xs text-muted-foreground">{t('automations.dialogDesc')}</p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="tabular-nums" data-testid="automations-cap-badge">
              {t('automations.capBadge', { count: String(enabledCount), max: String(maxRules) })}
            </Badge>
            {pendingCount > 0 && (
              <Badge variant="proposal" className="tabular-nums" data-testid="automations-pending-badge">
                {t('automations.toolbarPendingBadge', { count: String(pendingCount) })}
              </Badge>
            )}
          </div>
        </div>
      )}

      <div
        className="flex flex-wrap gap-1.5 border-b border-border pb-2"
        role="tablist"
        aria-label={t('automations.tabs.tablistAria')}
      >
        {(
          [
            { key: 'rules', label: t('automations.tabs.rules', { count: String(rules.length) }) },
            { key: 'proposals', label: t('automations.tabs.proposals', { count: String(pendingCount) }) },
            { key: 'runs', label: t('automations.tabs.runs', { count: String(runs.length) }) },
          ] as const
        ).map((item) => (
          <Button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            variant={tab === item.key ? 'secondary' : 'ghost'}
            size="sm"
            className="min-h-11 sm:min-h-9"
            onClick={() => setTab(item.key)}
            data-testid={`automations-tab-${item.key}`}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {busyError && <ErrorText>{busyError}</ErrorText>}

      {tab === 'rules' && (
        <div className="space-y-4">
          {hasSlaBreach && (
            <section
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3"
              data-testid="automation-sla-watchdog-card"
            >
              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <ProjectIcon name="alertTriangle" className="size-4 shrink-0 text-warning" />
                  <h3 className="text-sm font-semibold text-foreground">{t('automations.slaWatchdog.heading')}</h3>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {slaOverdueCount > 0 && (
                    <Badge variant="destructive" className="tabular-nums" data-testid="automation-sla-overdue-badge">
                      {t('automations.slaWatchdog.overdueCount', { count: String(slaOverdueCount) })}
                    </Badge>
                  )}
                  {slaUnassignedUrgentCount > 0 && (
                    <Badge variant="warning" className="tabular-nums" data-testid="automation-sla-urgent-badge">
                      {t('automations.slaWatchdog.unassignedUrgentCount', { count: String(slaUnassignedUrgentCount) })}
                    </Badge>
                  )}
                  {slaTriageBreachCount > 0 && (
                    <Badge variant="warning" className="tabular-nums" data-testid="automation-sla-triage-badge">
                      {t('automations.slaWatchdog.triageBreachCount', {
                        count: String(slaTriageBreachCount),
                        hours: String(slaTriageHours),
                      })}
                    </Badge>
                  )}
                </div>
              </div>
              {canManage && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => handleCustomizeTemplate(slaRecommendedRecipeId)}
                  data-testid="automation-sla-watchdog-enable-btn"
                >
                  <ProjectIcon name="play" className="size-3.5" />
                  <span>{t('automations.slaWatchdog.enableBtn')}</span>
                </Button>
              )}
            </section>
          )}

          {canManage && recommendations.length > 0 && (
            <section
              className="space-y-2.5 rounded-lg border border-primary/30 bg-primary/5 p-3"
              data-testid="automation-recommendations-banner"
            >
              <div className="flex items-center gap-1.5">
                <ProjectIcon name="sparkles" className="size-4 text-primary" />
                <h3 className="text-sm font-semibold text-foreground">{t('automations.recommendations.heading')}</h3>
              </div>
              <p className="text-xs text-muted-foreground">{t('automations.recommendations.hint')}</p>
              <div className="grid gap-2 sm:grid-cols-3">
                {recommendations.map((rec) => {
                  const tpl = PROJECT_AUTOMATION_STARTER_TEMPLATES.find((item) => item.id === rec.templateKey);
                  if (!tpl) return null;
                  return (
                    <div
                      key={rec.templateKey}
                      className="flex min-w-0 flex-col justify-between gap-2 rounded-md border border-border bg-card p-2.5"
                      data-testid={`automation-recommendation-card-${rec.templateKey}`}
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-foreground">{tpl.name[locale]}</span>
                          <Badge variant={rec.tier === 2 ? 'proposal' : 'outline'}>
                            {rec.tier === 2 ? t('automations.tiers.tier2') : t('automations.tiers.tier1')}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {t(`automations.recommendations.reason.${rec.templateKey}`, {
                            count: String(rec.signalCount),
                          })}
                        </p>
                      </div>
                      <div className="pt-1">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 sm:min-h-8"
                          disabled={createRule.isPending || atLimit}
                          onClick={() => handleInstallTemplate(rec.templateKey)}
                          data-testid={`automation-recommendation-enable-${rec.templateKey}`}
                        >
                          <ProjectIcon name="play" className="size-3.5" />
                          <span>
                            {createRule.isPending
                              ? t('automations.recommendations.enablingBtn')
                              : t('automations.recommendations.enableBtn')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {canManage && (
            <section
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
              data-testid="automation-template-gallery"
            >
              <div className="space-y-1">
                <div className="flex items-center gap-1.5">
                  <ProjectIcon name="template" className="size-4 text-primary" />
                  <h3 className="text-sm font-semibold text-foreground">{t('automations.templates.heading')}</h3>
                </div>
                <p className="text-xs text-muted-foreground">{t('automations.templates.hint')}</p>
              </div>

              <div
                className="flex flex-wrap gap-1.5"
                role="tablist"
                aria-label={t('automations.templates.categoryFilterAria')}
                data-testid="automation-recipe-category-tablist"
              >
                {AUTOMATION_RECIPE_CATEGORY_FILTERS.map((catKey, idx) => {
                  const isSelected = recipeCategory === catKey;
                  const catCount = filterStarterTemplatesByCategory(catKey).length;
                  return (
                    <Button
                      key={catKey}
                      ref={(el) => {
                        recipeCategoryTabRefs.current[catKey] = el;
                      }}
                      id={`${formId}-recipe-cat-tab-${catKey}`}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      aria-controls={`${formId}-recipe-cat-panel`}
                      tabIndex={isSelected ? 0 : -1}
                      variant={isSelected ? 'secondary' : 'outline'}
                      size="sm"
                      className="min-h-11 sm:min-h-9"
                      onClick={() => setRecipeCategory(catKey)}
                      onKeyDown={(event) => handleRecipeCategoryKeyDown(event, idx)}
                      data-testid={`automation-recipe-category-tab-${catKey}`}
                    >
                      <span>{t(`automations.templates.categories.${catKey}`)}</span>
                      <Badge variant="outline" className="ml-1 tabular-nums">
                        {String(catCount)}
                      </Badge>
                    </Button>
                  );
                })}
              </div>

              <div
                id={`${formId}-recipe-cat-panel`}
                role="tabpanel"
                aria-labelledby={`${formId}-recipe-cat-tab-${recipeCategory}`}
                className="grid gap-2.5 sm:grid-cols-2"
                data-testid="automation-recipe-category-panel"
              >
                {visibleRecipeCards.map(({ tpl, sentence: recipeSentence }) => (
                    <div
                      key={tpl.id}
                      className="flex min-w-0 flex-col justify-between gap-2.5 rounded-md border border-border bg-card p-3"
                      data-testid={`automation-template-card-${tpl.id}`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-semibold text-foreground">{tpl.name[locale]}</span>
                          <Badge variant={tpl.tier === 2 ? 'proposal' : 'outline'}>
                            {tpl.tier === 2 ? t('automations.tiers.tier2') : t('automations.tiers.tier1')}
                          </Badge>
                          <Badge variant="secondary">{t(`automations.templates.categories.${tpl.category}`)}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">{tpl.description[locale]}</p>
                        <div
                          className="space-y-1 rounded-md border border-border/70 bg-muted/30 p-2 text-xs leading-relaxed text-foreground"
                          data-testid={`automation-template-preview-${tpl.id}`}
                        >
                          <p className="flex flex-wrap items-center gap-1.5 break-words">
                            <Badge variant="brand">{t('automations.preview.whenChip')}</Badge>{' '}
                            <span>{recipeSentence.whenText}</span>
                          </p>
                          {recipeSentence.ifText && (
                            <p className="flex flex-wrap items-center gap-1.5 break-words">
                              <Badge variant="outline">{t('automations.preview.ifChip')}</Badge>{' '}
                              <span>{recipeSentence.ifText}</span>
                            </p>
                          )}
                          <p className="flex flex-wrap items-center gap-1.5 break-words">
                            <Badge variant="secondary">{t('automations.preview.thenChip')}</Badge>{' '}
                            <span>{recipeSentence.thenText}</span>
                          </p>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={createRule.isPending || atLimit}
                          onClick={() => handleInstallTemplate(tpl.id)}
                          data-testid={`automation-template-install-${tpl.id}`}
                        >
                          <ProjectIcon name="play" className="size-3.5" />
                          <span>{t('automations.templates.installBtn')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          onClick={() => handleCustomizeTemplate(tpl.id)}
                          data-testid={`automation-template-load-${tpl.id}`}
                        >
                          <ProjectIcon name="filters" className="size-3.5" />
                          <span>{t('automations.templates.customizeBtn')}</span>
                        </Button>
                      </div>
                    </div>
                  ))}
              </div>
            </section>
          )}

          {canManage && (
            <ProjectAutomationNlBar
              formId={formId}
              locale={locale}
              prompt={vyPrompt}
              onPromptChange={setVyPrompt}
              onSubmitPrompt={(trimmed) => {
                setVyAiNotice(null);
                draftWithVy.mutate(trimmed);
              }}
              isDrafting={draftWithVy.isPending}
              isSaving={createRule.isPending}
              draft={vyDraft}
              draftSource={vyDraftSource}
              notice={vyAiNotice}
              onSaveDraft={handleSaveVyDraft}
              onLoadIntoBuilder={handleLoadVyDraftIntoBuilder}
              onDiscardDraft={() => {
                setVyDraft(null);
                setVyDraftSource(null);
              }}
              triggerLabel={(ev) => triggerTranslation(t, ev)}
            />
          )}

          {canManage && (
            <form id={formId} onSubmit={handleSubmitRule} className="space-y-3 rounded-lg border border-border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">
                  {editingRuleId ? t('automations.form.editHeading') : t('automations.form.createHeading')}
                </h3>
                {editingRuleId && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    onClick={resetBuilder}
                    data-testid="automations-rule-cancel-edit-btn"
                  >
                    {t('automations.form.cancelEditBtn')}
                  </Button>
                )}
              </div>
              {atLimit && !editingRuleId && <p className="text-xs text-muted-foreground">{t('automations.capHint')}</p>}

              <div
                className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2.5"
                aria-live="polite"
                data-testid="automation-builder-live-preview"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="text-xs font-semibold text-foreground">
                    {t('automations.preview.builderHeading')}
                  </span>
                  <span className="text-xs text-muted-foreground">{t('automations.preview.builderHint')}</span>
                </div>
                <p
                  className="flex flex-wrap items-center gap-1.5 break-words text-xs leading-relaxed text-foreground"
                  data-testid="automation-builder-live-preview-sentence"
                >
                  <Badge variant="brand">{t('automations.preview.whenChip')}</Badge>{' '}
                  <span>{liveBuilderSentence.whenText}</span>
                  {liveBuilderSentence.ifText && (
                    <>
                      {' '}
                      <span aria-hidden="true" className="text-muted-foreground">
                        ·
                      </span>{' '}
                      <Badge variant="outline">{t('automations.preview.ifChip')}</Badge>{' '}
                      <span>{liveBuilderSentence.ifText}</span>
                    </>
                  )}{' '}
                  <span aria-hidden="true" className="text-muted-foreground">
                    ·
                  </span>{' '}
                  <Badge variant="secondary">{t('automations.preview.thenChip')}</Badge>{' '}
                  <span>{liveBuilderSentence.thenText}</span>
                </p>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-name`}>{t('automations.form.nameLabel')}</Label>
                  <Input
                    id={`${formId}-name`}
                    value={name}
                    onChange={(e) => {
                      clearStaleNlPreview();
                      setName(e.target.value);
                    }}
                    placeholder={t('automations.form.namePlaceholder')}
                    maxLength={PROJECT_AUTOMATION_RULE_NAME_MAX}
                    required
                    data-testid="automations-rule-name-input"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${formId}-trigger`}>{t('automations.form.triggerLabel')}</Label>
                  <NativeSelect
                    id={`${formId}-trigger`}
                    value={triggerEvent}
                    onChange={(e) => handleTriggerChange(e.target.value as ProjectAutomationTriggerEvent)}
                    data-testid="automations-rule-trigger-select"
                  >
                    {PROJECT_AUTOMATION_TRIGGER_EVENTS.map((ev) => (
                      <NativeSelectOption key={ev} value={ev}>
                        {triggerTranslation(t, ev)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  {triggerEvent === 'task.due_soon' && (
                    <div className="space-y-1 pt-1.5">
                      <Label htmlFor={`${formId}-days-before`}>{t('automations.form.triggerDaysBeforeLabel')}</Label>
                      <NativeSelect
                        id={`${formId}-days-before`}
                        value={String(triggerConfigDaysBefore)}
                        onChange={(e) => {
                          clearStaleNlPreview();
                          const nextDays = Number.parseInt(e.target.value, 10);
                          if (Number.isInteger(nextDays)) {
                            setTriggerConfigDaysBefore(nextDays);
                          }
                        }}
                        data-testid="automations-rule-days-before-select"
                      >
                        {DUE_SOON_DAYS_OPTIONS.map((days) => (
                          <NativeSelectOption key={days} value={String(days)}>
                            {t('automations.form.triggerDaysBeforeOption', { days })}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <p className="text-xs text-muted-foreground" data-testid="automations-rule-due-soon-help">
                        {t('automations.form.triggerDueSoonHelp')}
                      </p>
                    </div>
                  )}
                  {triggerEvent === 'custom_field.changed' && (
                    <div className="space-y-1 pt-1.5">
                      <Label htmlFor={`${formId}-trigger-cf`}>{t('automations.form.triggerCustomFieldLabel')}</Label>
                      <NativeSelect
                        id={`${formId}-trigger-cf`}
                        value={triggerConfigFieldId}
                        onChange={(e) => {
                          clearStaleNlPreview();
                          setTriggerConfigFieldId(e.target.value);
                        }}
                        data-testid="automations-rule-custom-field-select"
                      >
                        <NativeSelectOption value="">{t('automations.form.triggerCustomFieldAll')}</NativeSelectOption>
                        {customFields
                          .filter((cf) => cf.archivedAt === null || cf.id === triggerConfigFieldId)
                          .map((cf) => (
                            <NativeSelectOption key={cf.id} value={cf.id}>
                              {cf.archivedAt ? `${cf.name} (${t('automations.form.triggerCustomFieldArchived')})` : cf.name}
                            </NativeSelectOption>
                          ))}
                        {triggerConfigFieldId && !customFields.some((cf) => cf.id === triggerConfigFieldId) && (
                          <NativeSelectOption value={triggerConfigFieldId}>
                            {t('automations.form.triggerCustomFieldArchived')}
                          </NativeSelectOption>
                        )}
                      </NativeSelect>
                    </div>
                  )}
                  {triggerEvent === 'meeting.minutes_published' && (
                    <p className="text-xs text-muted-foreground" data-testid="automations-rule-minutes-published-help">
                      {t('automations.form.meetingMinutesPublishedHelp')}
                    </p>
                  )}
                  {triggerEvent === 'meeting.action_item_overdue' && (
                    <p className="text-xs text-muted-foreground" data-testid="automations-rule-overdue-help">
                      {t('automations.form.meetingOverdueHelp')}
                    </p>
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${formId}-desc`}>{t('automations.form.descriptionLabel')}</Label>
                <Input
                  id={`${formId}-desc`}
                  value={description}
                  onChange={(e) => {
                    clearStaleNlPreview();
                    setDescription(e.target.value);
                  }}
                  placeholder={t('automations.form.descriptionPlaceholder')}
                  maxLength={PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX}
                />
              </div>

              {/* Multi-Condition Builder (0 to 10 AND-chained conditions) */}
              {isMeetingRule ? (
                <p
                  className="rounded-md border border-border bg-muted/15 p-2.5 text-xs text-muted-foreground"
                  data-testid="automation-meeting-no-conditions"
                >
                  {t('automations.form.meetingNoConditions')}
                </p>
              ) : hasNoConditions ? (
                <p
                  className="rounded-md border border-border bg-muted/15 p-2.5 text-xs text-muted-foreground"
                  data-testid="automation-project-level-no-conditions"
                >
                  {t('automations.form.projectLevelNoConditions')}
                </p>
              ) : (
                <div className="space-y-2 rounded-md border border-border bg-muted/15 p-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      {t('automations.form.conditionsHeading')} ({conditionRows.length}/{PROJECT_AUTOMATION_CONDITIONS_MAX})
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 sm:min-h-8"
                      disabled={conditionRows.length >= PROJECT_AUTOMATION_CONDITIONS_MAX}
                      onClick={() => {
                        clearStaleNlPreview();
                        setConditionRows((prev) =>
                          prev.length >= PROJECT_AUTOMATION_CONDITIONS_MAX
                            ? prev
                            : [...prev, createEmptyConditionDraftRow(nextRowId('cond'), customFields[0]?.id ?? '')],
                        );
                      }}
                      data-testid="automation-add-condition"
                    >
                      <ProjectIcon name="plus" className="size-3.5" />
                      <span>{t('automations.form.addConditionBtn')}</span>
                    </Button>
                  </div>

                  {conditionRows.map((row, idx) => {
                    const needsNoValue = row.op === 'is_set' || row.op === 'is_empty';
                    const isListOp = row.op === 'in' || row.op === 'not_in';
                    return (
                      <div
                        key={row.id}
                        className="space-y-1.5 rounded-md border border-border bg-card p-2"
                        data-testid={`automation-condition-row-${idx}`}
                      >
                        {idx > 0 && (
                          <Badge variant="outline" className="text-xs">
                            {t('automations.form.conditionAndBadge')}
                          </Badge>
                        )}
                        <div className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto] sm:items-end">
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-cond-field-${idx}`}>{t('automations.form.conditionFieldLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-cond-field-${idx}`}
                              value={row.field}
                              onChange={(e) => {
                                const nextField = e.target.value as ProjectAutomationConditionField | '';
                                const nextOp =
                                  nextField === 'overdue_days' && (row.op === 'in' || row.op === 'not_in')
                                    ? 'gte'
                                    : nextField === 'goal_health' && (row.op === 'gte' || row.op === 'lte')
                                      ? 'eq'
                                      : row.op;
                                updateConditionRow(row.id, {
                                  field: nextField,
                                  op: nextOp,
                                  value:
                                    nextField === 'goal_health'
                                      ? nextOp === 'in' || nextOp === 'not_in'
                                        ? 'at_risk, off_track'
                                        : 'at_risk'
                                      : '',
                                });
                              }}
                            >
                              <NativeSelectOption value="">{t('automations.form.conditionNone')}</NativeSelectOption>
                              {conditionFieldOptions.map((cfKey) => (
                                <NativeSelectOption key={cfKey} value={cfKey}>
                                  {t(`automations.conditionFields.${cfKey}`)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>

                          {row.field && (
                            <>
                              <div className="space-y-1">
                                <Label htmlFor={`${formId}-cond-op-${idx}`}>{t('automations.form.conditionOpLabel')}</Label>
                                <NativeSelect
                                  id={`${formId}-cond-op-${idx}`}
                                  value={row.op}
                                  onChange={(e) =>
                                    updateConditionRow(row.id, {
                                      op: e.target.value as ProjectAutomationConditionOp,
                                    })
                                  }
                                >
                                  {conditionOpsForField(row.field).map((opKey) => (
                                    <NativeSelectOption key={opKey} value={opKey}>
                                      {t(`automations.conditionOps.${opKey}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>

                              <div className="space-y-1">
                                <Label htmlFor={`${formId}-cond-val-${idx}`}>{t('automations.form.conditionValueLabel')}</Label>
                                {row.field === 'custom_field' ? (
                                  <div className="flex gap-1">
                                    <NativeSelect
                                      aria-label={t('automations.conditionFields.custom_field')}
                                      value={row.customFieldId}
                                      onChange={(e) => updateConditionRow(row.id, { customFieldId: e.target.value })}
                                    >
                                      {customFields.map((cf) => (
                                        <NativeSelectOption key={cf.id} value={cf.id}>
                                          {cf.name}
                                        </NativeSelectOption>
                                      ))}
                                    </NativeSelect>
                                    <Input
                                      id={`${formId}-cond-val-${idx}`}
                                      value={row.value}
                                      onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                      disabled={needsNoValue}
                                    />
                                  </div>
                                ) : !needsNoValue && !isListOp && row.field === 'status' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {PROJECT_AUTOMATION_TASK_STATUSES.map((st) => (
                                      <NativeSelectOption key={st} value={st}>
                                        {st}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'priority' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {PROJECT_TASK_PRIORITIES.map((p) => (
                                      <NativeSelectOption key={p} value={p}>
                                        {p}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'issue_type' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {PROJECT_TASK_ISSUE_TYPES.map((it) => (
                                      <NativeSelectOption key={it} value={it}>
                                        {it}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'column_id' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {columns.map((c) => (
                                      <NativeSelectOption key={c.id} value={c.id}>
                                        {c.name}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'label_id' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {labels.map((l) => (
                                      <NativeSelectOption key={l.id} value={l.id}>
                                        {l.name}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'assignee_user_id' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {members.map((m) => (
                                      <NativeSelectOption key={m.userId} value={m.userId}>
                                        {m.displayName ?? m.email ?? m.userId}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'cycle_id' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {cycles.map((cy) => (
                                      <NativeSelectOption key={cy.id} value={cy.id}>
                                        {cy.name}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'milestone_id' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {milestones.map((m) => (
                                      <NativeSelectOption key={m.id} value={m.id}>
                                        {m.name}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : !needsNoValue && !isListOp && row.field === 'goal_health' ? (
                                  <NativeSelect
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                  >
                                    <NativeSelectOption value="">...</NativeSelectOption>
                                    {PROJECT_AUTOMATION_GOAL_HEALTH_VALUES.map((gh) => (
                                      <NativeSelectOption key={gh} value={gh}>
                                        {t(`automations.goalHealth.${gh}`)}
                                      </NativeSelectOption>
                                    ))}
                                  </NativeSelect>
                                ) : row.field === 'overdue_days' ? (
                                  <Input
                                    id={`${formId}-cond-val-${idx}`}
                                    type="number"
                                    min={0}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                    disabled={needsNoValue}
                                  />
                                ) : (
                                  <Input
                                    id={`${formId}-cond-val-${idx}`}
                                    value={row.value}
                                    onChange={(e) => updateConditionRow(row.id, { value: e.target.value })}
                                    disabled={needsNoValue}
                                  />
                                )}
                              </div>
                            </>
                          )}

                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="max-md:min-h-11 max-md:min-w-11 sm:min-h-9 sm:min-w-9"
                            aria-label={t('automations.form.removeConditionAria', { index: String(idx + 1) })}
                            onClick={() => {
                              clearStaleNlPreview();
                              setConditionRows((prev) => prev.filter((item) => item.id !== row.id));
                            }}
                            data-testid={`automation-remove-condition-${idx}`}
                          >
                            <ProjectIcon name="remove" className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Multi-Action Visual Builder (1 to 5 chained actions) */}
              <div className="space-y-2 rounded-md border border-border bg-muted/15 p-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('automations.form.actionsHeading')} ({actionRows.length}/{PROJECT_AUTOMATION_ACTIONS_MAX})
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    disabled={actionRows.length >= PROJECT_AUTOMATION_ACTIONS_MAX}
                    onClick={() => {
                      clearStaleNlPreview();
                      setActionRows((prev) =>
                        prev.length >= PROJECT_AUTOMATION_ACTIONS_MAX
                          ? prev
                          : [...prev, createDefaultActionDraftRowFor(triggerEvent, nextRowId('act'), actionDefaults)],
                      );
                    }}
                    data-testid="automation-add-action"
                  >
                    <ProjectIcon name="plus" className="size-3.5" />
                    <span>{t('automations.form.addActionBtn')}</span>
                  </Button>
                </div>

                {actionRows.map((row, idx) => {
                  const tier = actionTier(row.type);
                  return (
                    <div
                      key={row.id}
                      className="space-y-2 rounded-md border border-border bg-card p-2.5"
                      data-testid={`automation-action-row-${idx}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="tabular-nums">
                            #{idx + 1}
                          </Badge>
                          <Badge variant={tier === 2 ? 'proposal' : 'secondary'}>
                            {tier === 2 ? t('automations.tiers.tier2') : t('automations.tiers.tier1')}
                          </Badge>
                        </div>
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="max-md:min-h-11 max-md:min-w-11 sm:min-h-8 sm:min-w-8"
                            disabled={idx === 0}
                            aria-label={t('automations.form.moveActionUpAria', { index: String(idx + 1) })}
                            onClick={() => moveActionRow(idx, -1)}
                            data-testid={`automation-move-action-up-${idx}`}
                          >
                            <ProjectIcon name="arrowUp" className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="max-md:min-h-11 max-md:min-w-11 sm:min-h-8 sm:min-w-8"
                            disabled={idx === actionRows.length - 1}
                            aria-label={t('automations.form.moveActionDownAria', { index: String(idx + 1) })}
                            onClick={() => moveActionRow(idx, 1)}
                            data-testid={`automation-move-action-down-${idx}`}
                          >
                            <ProjectIcon name="arrowDown" className="size-3.5" />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="max-md:min-h-11 max-md:min-w-11 sm:min-h-8 sm:min-w-8"
                            disabled={actionRows.length <= 1}
                            aria-label={t('automations.form.removeActionAria', { index: String(idx + 1) })}
                            onClick={() => {
                              clearStaleNlPreview();
                              setActionRows((prev) => (prev.length <= 1 ? prev : prev.filter((item) => item.id !== row.id)));
                            }}
                            data-testid={`automation-remove-action-${idx}`}
                          >
                            <ProjectIcon name="remove" className="size-3.5" />
                          </Button>
                        </div>
                      </div>

                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor={`${formId}-action-${idx}`}>{t('automations.form.actionTypeLabel')}</Label>
                          <NativeSelect
                            id={`${formId}-action-${idx}`}
                            value={row.type}
                            onChange={(e) => {
                              updateActionRow(row.id, actionRowPatchForType(row, e.target.value as BuilderActionType, actionDefaults));
                            }}
                            data-testid={idx === 0 ? 'automations-rule-action-select' : `automations-rule-action-select-${idx}`}
                          >
                            {(actionTypeOptions.includes(row.type) ? actionTypeOptions : [...actionTypeOptions, row.type]).map((actKey) => (
                              <NativeSelectOption key={actKey} value={actKey}>
                                {t(`automations.actions.${actKey}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>

                        {row.type === 'set_priority' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-priority-${idx}`}>{t('automations.form.actionPriorityLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-priority-${idx}`}
                              value={row.priority}
                              onChange={(e) => updateActionRow(row.id, { priority: e.target.value as ProjectTaskPriority })}
                            >
                              {PROJECT_TASK_PRIORITIES.map((p) => (
                                <NativeSelectOption key={p} value={p}>
                                  {p}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}

                        {row.type === 'create_task' && (
                          <div className="space-y-1 sm:col-span-2">
                            <Label htmlFor={`${formId}-act-task-title-${idx}`}>{t('automations.form.actionTaskTitleLabel')}</Label>
                            <Input
                              id={`${formId}-act-task-title-${idx}`}
                              value={row.taskTitle}
                              onChange={(e) => updateActionRow(row.id, { taskTitle: e.target.value })}
                              placeholder={t('automations.form.actionTaskTitlePlaceholder')}
                              maxLength={PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX}
                              required
                              aria-describedby={
                                triggerEvent === 'budget.threshold_crossed'
                                  ? `${formId}-act-task-budget-note-${idx}`
                                  : undefined
                              }
                              data-testid={`automation-create-task-title-${idx}`}
                            />
                            {triggerEvent === 'budget.threshold_crossed' && (
                              <p
                                id={`${formId}-act-task-budget-note-${idx}`}
                                className="text-xs text-muted-foreground"
                                data-testid={`automation-budget-create-task-note-${idx}`}
                              >
                                {t('automations.form.budgetCreateTaskVisibilityNote')}
                              </p>
                            )}
                            <div className="grid gap-2 sm:grid-cols-3">
                              <div className="space-y-1">
                                <Label htmlFor={`${formId}-act-task-priority-${idx}`}>{t('automations.form.actionPriorityLabel')}</Label>
                                <NativeSelect
                                  id={`${formId}-act-task-priority-${idx}`}
                                  value={row.priority}
                                  onChange={(e) => updateActionRow(row.id, { priority: e.target.value as ProjectTaskPriority })}
                                >
                                  {PROJECT_TASK_PRIORITIES.map((p) => (
                                    <NativeSelectOption key={p} value={p}>
                                      {p}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`${formId}-act-task-column-${idx}`}>{t('automations.form.actionColumnLabel')}</Label>
                                <NativeSelect
                                  id={`${formId}-act-task-column-${idx}`}
                                  value={row.columnId}
                                  onChange={(e) => updateActionRow(row.id, { columnId: e.target.value })}
                                >
                                  <NativeSelectOption value="">{t('automations.form.actionTaskColumnDefault')}</NativeSelectOption>
                                  {columns.map((c) => (
                                    <NativeSelectOption key={c.id} value={c.id}>
                                      {c.name}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`${formId}-act-task-assignee-${idx}`}>{t('automations.form.actionAssigneeLabel')}</Label>
                                <NativeSelect
                                  id={`${formId}-act-task-assignee-${idx}`}
                                  value={row.userId}
                                  onChange={(e) => updateActionRow(row.id, { userId: e.target.value })}
                                >
                                  <NativeSelectOption value="">{t('automations.form.actionTaskAssigneeNone')}</NativeSelectOption>
                                  {taskAssigneeOptions(members).map((m) => (
                                    <NativeSelectOption key={m.userId} value={m.userId} disabled={m.disabled}>
                                      {m.disabled ? `${m.label} (${t('automations.form.actionTaskAssigneeNoPosition')})` : m.label}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                            </div>
                          </div>
                        )}

                        {row.type === 'set_status' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-status-${idx}`}>{t('automations.form.actionStatusLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-status-${idx}`}
                              value={row.status}
                              onChange={(e) =>
                                updateActionRow(row.id, {
                                  status: e.target.value as (typeof PROJECT_AUTOMATION_TASK_STATUSES)[number],
                                })
                              }
                            >
                              {PROJECT_AUTOMATION_TASK_STATUSES.map((st) => (
                                <NativeSelectOption key={st} value={st}>
                                  {st}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}

                        {row.type === 'set_column' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-column-${idx}`}>{t('automations.form.actionColumnLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-column-${idx}`}
                              value={row.columnId}
                              onChange={(e) => updateActionRow(row.id, { columnId: e.target.value })}
                            >
                              {columns.map((c) => (
                                <NativeSelectOption key={c.id} value={c.id}>
                                  {c.name}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}

                        {(row.type === 'add_label' || row.type === 'remove_label') && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-label-${idx}`}>{t('automations.form.actionLabelLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-label-${idx}`}
                              value={row.labelId}
                              onChange={(e) => updateActionRow(row.id, { labelId: e.target.value })}
                            >
                              {labels.map((l) => (
                                <NativeSelectOption key={l.id} value={l.id}>
                                  {l.name}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}

                        {row.type === 'assign_member' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-assignee-${idx}`}>{t('automations.form.actionAssigneeLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-assignee-${idx}`}
                              value={row.userId}
                              onChange={(e) => updateActionRow(row.id, { userId: e.target.value })}
                            >
                              {members.map((m) => (
                                <NativeSelectOption key={m.userId} value={m.userId}>
                                  {m.displayName ?? m.email ?? m.userId}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        )}

                        {row.type === 'set_custom_field' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-cf-${idx}`}>{t('automations.form.actionCustomFieldLabel')}</Label>
                            <div className="flex gap-1">
                              <NativeSelect
                                id={`${formId}-act-cf-${idx}`}
                                value={row.customFieldId}
                                onChange={(e) => updateActionRow(row.id, { customFieldId: e.target.value })}
                              >
                                {customFields.map((cf) => (
                                  <NativeSelectOption key={cf.id} value={cf.id}>
                                    {cf.name}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                              <Input
                                aria-label={t('automations.form.actionCustomFieldValueLabel')}
                                value={row.customFieldTextValue}
                                onChange={(e) => updateActionRow(row.id, { customFieldTextValue: e.target.value })}
                              />
                            </div>
                          </div>
                        )}

                        {row.type === 'notify_member' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-notify-${idx}`}>{t('automations.form.actionNotifyTargetLabel')}</Label>
                            <NativeSelect
                              id={`${formId}-act-notify-${idx}`}
                              value={row.notifyTarget}
                              onChange={(e) =>
                                updateActionRow(row.id, { notifyTarget: e.target.value as ProjectAutomationNotifyTarget })
                              }
                            >
                              {(
                                triggerEvent === 'budget.threshold_crossed'
                                  ? (['project_owner', 'specific_member'] as const)
                                  : (['assignee', 'creator', 'project_owner', 'specific_member'] as const)
                              ).map((nt) => (
                                <NativeSelectOption key={nt} value={nt}>
                                  {t(`automations.notifyTargets.${nt}`)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                            {row.notifyTarget === 'specific_member' && (
                              <NativeSelect
                                aria-label={t('automations.form.actionSpecificMemberLabel')}
                                value={row.userId}
                                onChange={(e) => updateActionRow(row.id, { userId: e.target.value })}
                              >
                                {members.map((m) => (
                                  <NativeSelectOption key={m.userId} value={m.userId}>
                                    {m.displayName ?? m.email ?? m.userId}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            )}
                          </div>
                        )}

                        {row.type === 'emit_webhook' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-webhook-${idx}`}>{t('automations.form.actionWebhookUrlLabel')}</Label>
                            <Input
                              id={`${formId}-act-webhook-${idx}`}
                              value={row.webhookUrl}
                              onChange={(e) => updateActionRow(row.id, { webhookUrl: e.target.value })}
                              placeholder={t('automations.form.webhookUrlPlaceholder')}
                            />
                          </div>
                        )}

                        {row.type === 'post_comms_message' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-act-comms-msg-${idx}`}>
                              {t('automations.form.actionCommsMessageLabel')}
                            </Label>
                            <Input
                              id={`${formId}-act-comms-msg-${idx}`}
                              value={row.commsMessageTemplate}
                              onChange={(e) => updateActionRow(row.id, { commsMessageTemplate: e.target.value })}
                              placeholder={t('automations.form.commsMessagePlaceholder')}
                              maxLength={PROJECT_AUTOMATION_COMMS_MESSAGE_MAX}
                              data-testid={`automation-comms-message-${idx}`}
                            />
                          </div>
                        )}

                        {row.type === 'wake_mcp_agent' && (
                          <div className="space-y-1">
                            <Label>{t('automations.form.actionGrantLabel')}</Label>
                            <p className="text-xs text-muted-foreground">{t('automations.form.actionGrantAuto')}</p>
                          </div>
                        )}
                      </div>

                      {row.type === 'create_subtasks_from_template' && (
                        <div className="space-y-1">
                          <Label htmlFor={`${formId}-act-subtasks-${idx}`}>
                            {t('automations.form.actionSubtaskTitlesLabel')}
                          </Label>
                          <Textarea
                            id={`${formId}-act-subtasks-${idx}`}
                            value={row.subtaskTitlesRaw}
                            onChange={(e) => updateActionRow(row.id, { subtaskTitlesRaw: e.target.value })}
                            rows={2}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap justify-end gap-2">
                {editingRuleId && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 sm:min-h-9"
                    onClick={resetBuilder}
                  >
                    {t('automations.form.cancelEditBtn')}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  disabled={simulateRule.isPending}
                  onClick={handleDryRunBuilder}
                  data-testid="automation-dry-run-btn"
                >
                  <ProjectIcon name="play" className="size-3.5" />
                  <span>
                    {simulateRule.isPending ? t('automations.dryRun.runningBtn') : t('automations.dryRun.runBtn')}
                  </span>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  disabled={(editingRuleId ? updateRule.isPending : createRule.isPending) || name.trim().length === 0}
                  data-testid={editingRuleId ? 'automations-rule-update-btn' : 'automations-rule-create-btn'}
                >
                  <ProjectIcon name={editingRuleId ? 'check' : 'plus'} className="size-3.5" />
                  <span>
                    {editingRuleId
                      ? updateRule.isPending
                        ? t('automations.form.updatingBtn')
                        : t('automations.form.updateBtn')
                      : createRule.isPending
                        ? t('automations.form.savingBtn')
                        : t('automations.form.saveBtn')}
                  </span>
                </Button>
              </div>
            </form>
          )}

          {dryRunResult && (
            <section
              aria-live="polite"
              className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
              data-testid="automation-dry-run-results"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <ProjectIcon name="play" className="size-4 text-primary" />
                    <h3 className="text-sm font-semibold text-foreground">{t('automations.dryRun.resultTitle')}</h3>
                    {dryRunLabel && <Badge variant="outline">{dryRunLabel}</Badge>}
                    <Badge variant="secondary">{t('automations.dryRun.noChangesNotice')}</Badge>
                  </div>
                  {dryRunFromMeeting ? (
                    <p className="text-xs text-muted-foreground" data-testid="automation-dry-run-meeting-notice">
                      {t('automations.dryRun.meetingNotice')}
                    </p>
                  ) : (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('automations.dryRun.summary', {
                        matched: String(dryRunResult.matchedCount),
                        evaluated: String(dryRunResult.evaluatedCount),
                      })}
                    </p>
                  )}
                  {dryRunResult.truncated && (
                    <p className="text-xs text-muted-foreground">
                      {t('automations.dryRun.truncatedNotice', {
                        max: String(PROJECT_AUTOMATION_SIMULATE_TASKS_MAX),
                      })}
                    </p>
                  )}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="max-md:min-h-11 max-md:min-w-11 sm:min-h-8"
                  onClick={() => {
                    setDryRunResult(null);
                    setDryRunLabel(null);
                    setDryRunFromMeeting(false);
                  }}
                  data-testid="automation-dry-run-close"
                >
                  <ProjectIcon name="remove" className="size-3.5" />
                  <span>{t('automations.dryRun.clearBtn')}</span>
                </Button>
              </div>

              {dryRunResult.plannedActions.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">{t('automations.dryRun.plannedActionsHeading')}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {dryRunResult.plannedActions.map((act, idx) => (
                      <Badge key={`${act.type}-${String(idx)}`} variant={act.tier === 2 ? 'proposal' : 'secondary'}>
                        {isKnownActionType(act.type) ? t(`automations.actions.${act.type}`) : act.type}
                        {' · '}
                        {act.tier === 2 ? t('automations.tiers.tier2') : t('automations.tiers.tier1')}
                      </Badge>
                    ))}
                  </div>
                </div>
              )}

              {!dryRunFromMeeting && (
                <div className="space-y-1.5">
                  <p className="text-xs font-medium text-foreground">{t('automations.dryRun.matchedTasksHeading')}</p>
                  {dryRunResult.matches.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('automations.dryRun.noMatches')}</p>
                  ) : (
                    <ul className="space-y-1.5">
                      {dryRunResult.matches.map((item) => (
                        <li
                          key={item.taskId}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-xs"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            {item.key && (
                              <Badge variant="outline" className="font-mono text-xs">
                                {item.key}
                              </Badge>
                            )}
                            <span className="truncate font-medium text-foreground">{item.title}</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Badge variant="outline">{item.status}</Badge>
                            <Badge variant="secondary">{item.priority}</Badge>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </section>
          )}

          {rulesQuery.isLoading ? (
            <ListSkeleton rows={3} />
          ) : rules.length === 0 ? (
            <Empty title={t('automations.form.empty')} compact />
          ) : (
            <div className="space-y-2.5">
              <div className="space-y-1">
                <Label htmlFor={`${formId}-rule-search`} className="sr-only">
                  {t('automations.ruleList.searchLabel')}
                </Label>
                <Input
                  id={`${formId}-rule-search`}
                  type="search"
                  value={ruleSearch}
                  onChange={(e) => setRuleSearch(e.target.value)}
                  placeholder={t('automations.ruleList.searchPlaceholder')}
                  className="min-h-11 sm:min-h-9"
                  data-testid="automations-rule-search-input"
                />
              </div>

              {filteredRules.length === 0 ? (
                <Empty title={t('automations.ruleList.searchEmpty')} compact />
              ) : (
                <ul className="space-y-2" data-testid="automations-rules-list">
                  {filteredRules.map((rule) => {
                    const ruleSentence = formatAutomationRuleSentence(rule, ruleSentenceLookup, locale);
                    const recentFailedCount = rule.recentFailedCount ?? 0;

                    return (
                      <li
                        key={rule.id}
                        className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-card p-3"
                        data-testid={`automation-rule-item-${rule.id}`}
                      >
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground">{rule.name}</span>
                            <Badge variant={rule.enabled ? 'success' : 'secondary'}>
                              {rule.enabled ? t('automations.form.enabledBadge') : t('automations.form.disabledBadge')}
                            </Badge>
                            {rule.aiDrafted && <Badge variant="proposal">{t('automations.form.aiDraftedBadge')}</Badge>}
                            {rule.lastRunStatus ? (
                              <Badge
                                variant={badgeVariantForRunStatus(rule.lastRunStatus)}
                                data-testid={`automation-rule-health-${rule.id}`}
                              >
                                {rule.lastRunAt
                                  ? t('automations.ruleList.healthLastRun', {
                                      status: t(`automations.runs.status.${rule.lastRunStatus}`),
                                      time: f.dateTime(rule.lastRunAt),
                                    })
                                  : t(`automations.runs.status.${rule.lastRunStatus}`)}
                              </Badge>
                            ) : (
                              <Badge variant="outline" data-testid={`automation-rule-health-${rule.id}`}>
                                {t('automations.ruleList.healthNever')}
                              </Badge>
                            )}
                            {recentFailedCount > 0 && (
                              <Badge
                                variant="destructive"
                                className="tabular-nums"
                                data-testid={`automation-rule-failed-count-${rule.id}`}
                              >
                                {t('automations.ruleList.healthRecentFailed', { count: String(recentFailedCount) })}
                              </Badge>
                            )}
                          </div>
                          <p
                            className="flex flex-wrap items-center gap-1.5 break-words rounded-md border border-border/70 bg-muted/25 px-2 py-1.5 text-xs leading-relaxed text-foreground"
                            data-testid={`automation-rule-summary-${rule.id}`}
                          >
                            <Badge variant="brand">{t('automations.preview.whenChip')}</Badge>{' '}
                            <span>{ruleSentence.whenText}</span>
                            {ruleSentence.ifText && (
                              <>
                                {' '}
                                <span aria-hidden="true" className="text-muted-foreground">
                                  ·
                                </span>{' '}
                                <Badge variant="outline">{t('automations.preview.ifChip')}</Badge>{' '}
                                <span>{ruleSentence.ifText}</span>
                              </>
                            )}{' '}
                            <span aria-hidden="true" className="text-muted-foreground">
                              ·
                            </span>{' '}
                            <Badge variant="secondary">{t('automations.preview.thenChip')}</Badge>{' '}
                            <span>{ruleSentence.thenText}</span>
                          </p>
                          {rule.description && <p className="text-xs text-muted-foreground">{rule.description}</p>}
                          <div className="flex flex-wrap gap-1.5 text-xs">
                            <Badge variant="outline">{triggerTranslation(t, rule.triggerEvent)}</Badge>
                            {rule.conditions.length > 0 && (
                              <Badge variant="outline">
                                {t('automations.form.conditionsBadge', { count: String(rule.conditions.length) })}
                              </Badge>
                            )}
                            {rule.actions.map((act, idx) => (
                              <Badge key={idx} variant={actionTier(act.type) === 2 ? 'proposal' : 'secondary'}>
                                {t(`automations.actions.${act.type}`)}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 sm:min-h-9"
                            disabled={simulateRule.isPending}
                            onClick={() => handleDryRunExistingRule(rule)}
                            data-testid={`automation-rule-dry-run-${rule.id}`}
                          >
                            <ProjectIcon name="play" className="size-3.5" />
                            <span>{t('automations.dryRun.ruleBtn')}</span>
                          </Button>
                          {canManage && (
                            <>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 sm:min-h-9"
                                disabled={createRule.isPending}
                                onClick={() => handleCloneRule(rule)}
                                data-testid={`automation-rule-clone-${rule.id}`}
                              >
                                <ProjectIcon name="template" className="size-3.5" />
                                <span>{t('automations.ruleList.cloneBtn')}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 sm:min-h-9"
                                onClick={() => handleEditRule(rule)}
                                data-testid={`automation-rule-edit-${rule.id}`}
                              >
                                <ProjectIcon name="edit" className="size-3.5" />
                                <span>{t('automations.form.editBtn')}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 sm:min-h-9"
                                disabled={updateRule.isPending}
                                onClick={() =>
                                  updateRule.mutate({
                                    projectId,
                                    ruleId: rule.id,
                                    enabled: !rule.enabled,
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                                data-testid={`automation-rule-toggle-${rule.id}`}
                              >
                                {rule.enabled ? t('automations.form.toggleOff') : t('automations.form.toggleOn')}
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 sm:min-h-9"
                                disabled={deleteRule.isPending}
                                onClick={() =>
                                  deleteRule.mutate({
                                    projectId,
                                    ruleId: rule.id,
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                                data-testid={`automation-rule-delete-${rule.id}`}
                              >
                                <ProjectIcon name="trash" className="size-3.5" />
                                <span>{t('automations.form.deleteBtn')}</span>
                              </Button>
                            </>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {tab === 'proposals' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5" data-testid="automation-proposals-filter-tabs">
              {(
                [
                  { key: 'pending', label: t('automations.proposals.filters.pending') },
                  { key: 'approved', label: t('automations.proposals.filters.approved') },
                  { key: 'rejected', label: t('automations.proposals.filters.rejected') },
                  { key: 'all', label: t('automations.proposals.filters.all') },
                ] as const
              ).map((item) => (
                <Button
                  key={item.key}
                  type="button"
                  size="sm"
                  variant={proposalStatusFilter === item.key ? 'secondary' : 'outline'}
                  aria-pressed={proposalStatusFilter === item.key}
                  className="min-h-11 sm:min-h-8"
                  onClick={() => setProposalStatusFilter(item.key)}
                  data-testid={`automation-proposals-filter-${item.key}`}
                >
                  <span>{item.label}</span>
                  {item.key === 'pending' && pendingCount > 0 && (
                    <Badge variant="proposal" className="ml-1 tabular-nums">
                      {String(pendingCount)}
                    </Badge>
                  )}
                </Button>
              ))}
            </div>
            {canWrite && (
              <AiActionButton
                aiModule="projects"
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-9"
                disabled={draftReleaseNotesMutation.isPending}
                onClick={() => draftReleaseNotesMutation.mutate()}
                data-testid="automations-vy-release-notes-btn"
              >
                <ProjectIcon name="sparkles" className="size-3.5" />
                <span>{t('automations.proposals.releaseNotesBtn')}</span>
              </AiActionButton>
            )}
          </div>

          {draftFormError && <ErrorText>{draftFormError}</ErrorText>}

          {proposalsQuery.isLoading ? (
            <ListSkeleton rows={3} />
          ) : proposals.length === 0 ? (
            <Empty title={t('automations.proposals.empty')} compact />
          ) : (
            <ul className="space-y-2.5" data-testid="automations-proposals-list">
              {proposals.map((prop) => {
                const previewLines = formatProposalPayloadPreview(prop);
                const needsVy = prop.payload.needsVyGeneration === true;
                const isEditing = editingProposalId === prop.id;
                const activeDraft = isEditing ? (proposalDraftForm ?? proposalToDraftFormState(prop)) : null;
                const canEditDraft = prop.status === 'pending' && canWrite && isProposalDraftEditable(prop.actionType);
                const isHydrating = hydratingProposalId === prop.id;
                const effectiveTaskId = prop.taskId ?? (typeof prop.payload.taskId === 'string' ? prop.payload.taskId : null);
                const taskLabel = prop.taskKey && prop.taskTitle
                  ? `[${prop.taskKey}] ${prop.taskTitle}`
                  : (prop.taskTitle ?? prop.taskKey ?? null);

                return (
                  <li
                    key={prop.id}
                    className="space-y-2 rounded-lg border border-border bg-card p-3"
                    data-testid={`automation-proposal-item-${prop.id}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground">
                          {prop.title ?? t(`automations.proposals.actionType.${prop.actionType}`)}
                        </span>
                        <Badge variant={badgeVariantForProposalStatus(prop.status)}>
                          {t(`automations.proposals.status.${prop.status}`)}
                        </Badge>
                        <AiWrittenBadge actorOrigin="mcp" tainted={prop.tainted} />
                      </div>
                      <span className="text-xs text-muted-foreground">{f.dateTime(prop.createdAt)}</span>
                    </div>

                    {(prop.ruleName || (effectiveTaskId && taskLabel)) && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        {prop.ruleName && (
                          <Badge variant="outline" data-testid={`automation-proposal-rule-${prop.id}`}>
                            {t('automations.proposals.ruleContextBadge', { name: prop.ruleName })}
                          </Badge>
                        )}
                        {effectiveTaskId && taskLabel && (
                          orgSlug ? (
                            <a
                              href={`/${encodeURIComponent(orgSlug)}/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(effectiveTaskId)}`}
                              className="inline-flex min-h-11 items-center font-medium text-primary underline-offset-2 hover:underline sm:min-h-0"
                              data-testid={`automation-proposal-task-link-${prop.id}`}
                            >
                              {taskLabel}
                            </a>
                          ) : (
                            <Badge variant="secondary" data-testid={`automation-proposal-task-link-${prop.id}`}>
                              {taskLabel}
                            </Badge>
                          )
                        )}
                      </div>
                    )}

                    {prop.reason && <p className="text-xs text-muted-foreground">{prop.reason}</p>}

                    {needsVy && (
                      <div className="space-y-2 rounded border border-border bg-muted/20 p-2.5">
                        <p
                          className="text-xs text-muted-foreground"
                          data-testid={`automation-proposal-needs-vy-hint-${prop.id}`}
                        >
                          {t('automations.proposals.needsVyBlockedHint')}
                        </p>
                        {prop.status === 'pending' && canWrite && !isEditing && (
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 sm:min-h-9"
                              disabled={hydrateProposalVy.isPending}
                              onClick={() => hydrateProposalVy.mutate(prop.id)}
                              data-testid="automation-proposal-hydrate-vy"
                            >
                              <ProjectIcon name="sparkles" className="size-3.5" />
                              <span>
                                {isHydrating
                                  ? t('automations.proposals.hydratingVyBtn')
                                  : t('automations.proposals.hydrateVyBtn')}
                              </span>
                            </Button>
                            {canEditDraft && (
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 sm:min-h-9"
                                onClick={() => openProposalDraftEditor(prop)}
                                data-testid="automation-proposal-manual-edit"
                              >
                                <ProjectIcon name="edit" className="size-3.5" />
                                <span>{t('automations.proposals.manualEditBtn')}</span>
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {!isEditing && previewLines.length > 0 && (
                      <div className="space-y-1 rounded border border-border bg-muted/25 p-2 text-xs text-foreground">
                        {previewLines.map((line, i) => (
                          <p key={i} className="whitespace-pre-wrap">
                            {line}
                          </p>
                        ))}
                      </div>
                    )}

                    {isEditing && activeDraft && (
                      <div
                        className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3"
                        data-testid={`automation-proposal-draft-editor-${prop.id}`}
                      >
                        {prop.actionType === 'draft_subtasks' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-draft-subtasks-${prop.id}`}>
                              {t('automations.proposals.editor.subtasksLabel')}
                            </Label>
                            <Textarea
                              id={`${formId}-draft-subtasks-${prop.id}`}
                              rows={4}
                              value={activeDraft.subtasksText}
                              placeholder={t('automations.proposals.editor.subtasksPlaceholder')}
                              onChange={(e) =>
                                setProposalDraftForm({ ...activeDraft, subtasksText: e.target.value })
                              }
                              data-testid="automation-proposal-draft-subtasks"
                            />
                          </div>
                        )}

                        {prop.actionType === 'triage_suggest' && (
                          <div className="space-y-2">
                            <div className="space-y-1">
                              <Label htmlFor={`${formId}-draft-priority-${prop.id}`}>
                                {t('automations.proposals.editor.priorityLabel')}
                              </Label>
                              <NativeSelect
                                id={`${formId}-draft-priority-${prop.id}`}
                                value={activeDraft.priority}
                                onChange={(e) =>
                                  setProposalDraftForm({
                                    ...activeDraft,
                                    priority: e.target.value as ProjectTaskPriority,
                                  })
                                }
                                data-testid="automation-proposal-draft-priority"
                              >
                                {TRIAGE_PRIORITY_OPTIONS.map((prio) => (
                                  <NativeSelectOption key={prio} value={prio}>
                                    {t(`softwareMeta.priorities.${prio}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${formId}-draft-reason-${prop.id}`}>
                                {t('automations.proposals.editor.reasonLabel')}
                              </Label>
                              <Textarea
                                id={`${formId}-draft-reason-${prop.id}`}
                                rows={2}
                                value={activeDraft.reason}
                                placeholder={t('automations.proposals.editor.reasonPlaceholder')}
                                onChange={(e) =>
                                  setProposalDraftForm({ ...activeDraft, reason: e.target.value })
                                }
                                data-testid="automation-proposal-draft-reason"
                              />
                            </div>
                          </div>
                        )}

                        {prop.actionType === 'summarize_thread' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-draft-summary-${prop.id}`}>
                              {t('automations.proposals.editor.summaryLabel')}
                            </Label>
                            <Textarea
                              id={`${formId}-draft-summary-${prop.id}`}
                              rows={4}
                              value={activeDraft.summaryText}
                              onChange={(e) =>
                                setProposalDraftForm({ ...activeDraft, summaryText: e.target.value })
                              }
                              data-testid="automation-proposal-draft-summary"
                            />
                          </div>
                        )}

                        {prop.actionType === 'draft_release_notes' && (
                          <div className="space-y-2">
                            <div className="space-y-1">
                              <Label htmlFor={`${formId}-draft-release-title-${prop.id}`}>
                                {t('automations.proposals.editor.releaseTitleLabel')}
                              </Label>
                              <Input
                                id={`${formId}-draft-release-title-${prop.id}`}
                                value={activeDraft.releaseTitle}
                                onChange={(e) =>
                                  setProposalDraftForm({ ...activeDraft, releaseTitle: e.target.value })
                                }
                                data-testid="automation-proposal-draft-release-title"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`${formId}-draft-release-body-${prop.id}`}>
                                {t('automations.proposals.editor.releaseBodyLabel')}
                              </Label>
                              <Textarea
                                id={`${formId}-draft-release-body-${prop.id}`}
                                rows={5}
                                value={activeDraft.releaseBodyMd}
                                onChange={(e) =>
                                  setProposalDraftForm({ ...activeDraft, releaseBodyMd: e.target.value })
                                }
                                data-testid="automation-proposal-draft-release-body"
                              />
                            </div>
                          </div>
                        )}

                        {prop.actionType === 'draft_portal_reply' && (
                          <div className="space-y-1">
                            <Label htmlFor={`${formId}-draft-reply-${prop.id}`}>
                              {t('automations.proposals.editor.replyBodyLabel')}
                            </Label>
                            <Textarea
                              id={`${formId}-draft-reply-${prop.id}`}
                              rows={4}
                              value={activeDraft.replyBody}
                              onChange={(e) =>
                                setProposalDraftForm({ ...activeDraft, replyBody: e.target.value })
                              }
                              data-testid="automation-proposal-draft-reply"
                            />
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11 sm:min-h-9"
                            disabled={updateProposalDraft.isPending}
                            onClick={() => handleSaveProposalDraft(prop)}
                            data-testid="automation-proposal-save-draft"
                          >
                            <ProjectIcon name="check" className="size-3.5" />
                            <span>{t('automations.proposals.saveDraftBtn')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 sm:min-h-9"
                            onClick={() => {
                              setEditingProposalId(null);
                              setProposalDraftForm(null);
                              setDraftFormError(null);
                            }}
                            data-testid="automation-proposal-cancel-draft"
                          >
                            <span>{t('automations.proposals.cancelEditBtn')}</span>
                          </Button>
                        </div>
                      </div>
                    )}

                    {prop.decisionNote && <p className="text-xs text-muted-foreground">{prop.decisionNote}</p>}
                    {prop.status === 'pending' && canWrite && (
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <Input
                          aria-label={t('automations.proposals.notePlaceholder')}
                          value={decisionNotes[prop.id] ?? ''}
                          onChange={(e) => setDecisionNotes((prev) => ({ ...prev, [prop.id]: e.target.value }))}
                          placeholder={t('automations.proposals.notePlaceholder')}
                          className="min-h-11 min-w-44 flex-1 sm:min-h-9"
                          maxLength={500}
                        />
                        {canEditDraft && !needsVy && !isEditing && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 sm:min-h-9"
                            onClick={() => openProposalDraftEditor(prop)}
                            data-testid={`automation-proposal-edit-draft-${prop.id}`}
                          >
                            <ProjectIcon name="edit" className="size-3.5" />
                            <span>{t('automations.proposals.editDraftBtn')}</span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={approveProposal.isPending || needsVy}
                          onClick={() =>
                            approveProposal.mutate({
                              projectId,
                              proposalId: prop.id,
                              decisionNote: decisionNotes[prop.id]?.trim() || null,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                          data-testid={`automation-proposal-approve-${prop.id}`}
                        >
                          <ProjectIcon name="check" className="size-3.5" />
                          <span>{t('automations.proposals.approveBtn')}</span>
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={rejectProposal.isPending}
                          onClick={() =>
                            rejectProposal.mutate({
                              projectId,
                              proposalId: prop.id,
                              decisionNote: decisionNotes[prop.id]?.trim() || null,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                          data-testid={`automation-proposal-reject-${prop.id}`}
                        >
                          <ProjectIcon name="remove" className="size-3.5" />
                          <span>{t('automations.proposals.rejectBtn')}</span>
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {tab === 'runs' && (
        <div className="space-y-3">
          <div className="grid gap-2 sm:grid-cols-2" data-testid="automations-runs-filters">
            <div className="space-y-1">
              <Label htmlFor={`${formId}-runs-rule-filter`} className="text-xs">
                {t('automations.runs.filterRuleLabel')}
              </Label>
              <NativeSelect
                id={`${formId}-runs-rule-filter`}
                value={runRuleFilter}
                onChange={(e) => setRunRuleFilter(e.target.value)}
                className="min-h-11 sm:min-h-9"
                data-testid="automations-runs-rule-filter"
              >
                <NativeSelectOption value="all">{t('automations.runs.filterRuleAll')}</NativeSelectOption>
                {rules.map((r) => (
                  <NativeSelectOption key={r.id} value={r.id}>
                    {r.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${formId}-runs-status-filter`} className="text-xs">
                {t('automations.runs.filterStatusLabel')}
              </Label>
              <NativeSelect
                id={`${formId}-runs-status-filter`}
                value={runStatusFilter}
                onChange={(e) => setRunStatusFilter(e.target.value as 'all' | ProjectAutomationRunStatus)}
                className="min-h-11 sm:min-h-9"
                data-testid="automations-runs-status-filter"
              >
                <NativeSelectOption value="all">{t('automations.runs.filterStatusAll')}</NativeSelectOption>
                {(['applied', 'deferred_locked', 'failed', 'skipped'] as const).map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`automations.runs.status.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {runsQuery.isLoading ? (
            <ListSkeleton rows={3} />
          ) : runs.length === 0 ? (
            <Empty title={t('automations.runs.empty')} compact />
          ) : (
            <ul className="space-y-2" data-testid="automations-runs-list">
              {runs.map((run) => {
                const resolvedRuleName = run.ruleName ?? ruleNameLookup.get(run.ruleId) ?? null;
                const taskLabel =
                  run.taskKey && run.taskTitle
                    ? `[${run.taskKey}] ${run.taskTitle}`
                    : (run.taskTitle ?? run.taskKey ?? null);
                const canRetry =
                  canWrite &&
                  (run.status === 'failed' || run.status === 'deferred_locked') &&
                  !isProjectAutomationMeetingTrigger(run.triggerEvent);
                const isRetrying = retryingRunId === run.id && retryRun.isPending;
                const isExpanded = Boolean(expandedRunIds[run.id]);
                const detailActions = Array.isArray(run.detail?.actions)
                  ? run.detail.actions.filter((a): a is string => typeof a === 'string')
                  : [];
                const detailReason = typeof run.detail?.reason === 'string' ? run.detail.reason : null;
                const detailRetryAttempt =
                  typeof run.detail?.retryAttempt === 'number' ? run.detail.retryAttempt : null;
                const hasDetail =
                  detailActions.length > 0 ||
                  detailReason !== null ||
                  Boolean(run.detail && Object.keys(run.detail).length > 0);

                return (
                  <li
                    key={run.id}
                    className="space-y-2 rounded-lg border border-border bg-card p-2.5 text-xs"
                    data-testid={`automation-run-item-${run.id}`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={badgeVariantForRunStatus(run.status)}>
                          {t(`automations.runs.status.${run.status}`)}
                        </Badge>
                        {resolvedRuleName && (
                          <span
                            className="font-semibold text-foreground"
                            data-testid={`automation-run-rule-${run.id}`}
                          >
                            {resolvedRuleName}
                          </span>
                        )}
                        <Badge variant="outline">{triggerTranslation(t, run.triggerEvent)}</Badge>
                        <Badge variant="secondary" className="tabular-nums">
                          {t('automations.runs.depthBadge', { depth: String(run.depth) })}
                        </Badge>
                        {detailRetryAttempt !== null && (
                          <Badge variant="outline" className="tabular-nums">
                            {t('automations.runs.retryAttemptBadge', { attempt: String(detailRetryAttempt) })}
                          </Badge>
                        )}
                        {run.errorCode && <span className="font-mono text-muted-foreground">{run.errorCode}</span>}
                      </div>
                      <span className="text-muted-foreground">{f.dateTime(run.createdAt)}</span>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        {run.taskId && taskLabel && (
                          orgSlug ? (
                            <a
                              href={`/${encodeURIComponent(orgSlug)}/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(run.taskId)}`}
                              className="inline-flex min-h-11 items-center font-medium text-primary underline-offset-2 hover:underline sm:min-h-0"
                              data-testid={`automation-run-task-link-${run.id}`}
                            >
                              {taskLabel}
                            </a>
                          ) : (
                            <Badge variant="secondary" data-testid={`automation-run-task-link-${run.id}`}>
                              {taskLabel}
                            </Badge>
                          )
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 sm:min-h-8"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedRunIds((prev) => ({
                              ...prev,
                              [run.id]: !prev[run.id],
                            }))
                          }
                          data-testid={`automation-run-detail-toggle-${run.id}`}
                        >
                          {isExpanded ? t('automations.runs.detailHideBtn') : t('automations.runs.detailShowBtn')}
                        </Button>
                        {canRetry && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 sm:min-h-8"
                            disabled={retryRun.isPending}
                            onClick={() => {
                              setRetryingRunId(run.id);
                              retryRun.mutate({
                                projectId,
                                runId: run.id,
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                            data-testid={`automation-run-retry-${run.id}`}
                          >
                            <ProjectIcon name="repeat" className="size-3.5" />
                            <span>
                              {isRetrying ? t('automations.runs.retryingBtn') : t('automations.runs.retryBtn')}
                            </span>
                          </Button>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div
                        className="space-y-1.5 rounded-md border border-border bg-muted/30 p-2 text-xs"
                        data-testid={`automation-run-detail-panel-${run.id}`}
                      >
                        {!hasDetail ? (
                          <p className="text-muted-foreground">{t('automations.runs.detailEmpty')}</p>
                        ) : (
                          <>
                            {detailActions.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {t('automations.runs.detailActionsLabel')}:
                                </span>
                                {detailActions.map((act, idx) => (
                                  <Badge key={idx} variant="secondary">
                                    {isKnownActionType(act) ? t(`automations.actions.${act}`) : act}
                                  </Badge>
                                ))}
                              </div>
                            )}
                            {detailReason && (
                              <p className="text-muted-foreground">
                                <span className="font-medium text-foreground">
                                  {t('automations.runs.detailReasonLabel')}:{' '}
                                </span>
                                {detailReason}
                              </p>
                            )}
                            {detailActions.length === 0 && detailReason === null && (
                              <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-xs text-muted-foreground">
                                {JSON.stringify(run.detail, null, 2)}
                              </pre>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
