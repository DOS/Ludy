// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 3 (#6621, Refs #6617; plan §2.3, ADR-0066 D-3): Projects Automations & @Vy Dialog.
// 3 tabs: Rules (Vy NL Rule Drafter + Tier 1 deterministic builder), Approval Queue (human 1-click Approve/Reject),
// and Runs Audit Log (applied / deferred_locked / skipped / failed).
import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_AUTOMATION_CONDITIONS_MAX,
  PROJECT_AUTOMATION_RULES_ENABLED_MAX,
  PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX,
  PROJECT_AUTOMATION_RULE_NAME_MAX,
  PROJECT_AUTOMATION_SUBTASKS_MAX,
  PROJECT_AUTOMATION_TASK_STATUSES,
  PROJECT_AUTOMATION_TRIGGER_EVENTS,
  PROJECT_TASK_PRIORITIES,
  normalizeSafeHttpsAutomationUrl,
  type ProjectAutomationAction,
  type ProjectAutomationCondition,
  type ProjectAutomationProposalView,
  type ProjectAutomationRuleDraft,
  type ProjectAutomationRuleView,
  type ProjectAutomationRunView,
  type ProjectAutomationTriggerEvent,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { AiActionButton } from './ai-action-button.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { Empty, ErrorText, ListSkeleton } from './ui.tsx';

export type AutomationsTab = 'rules' | 'proposals' | 'runs';

type BuilderActionType =
  | 'set_priority'
  | 'set_status'
  | 'set_column'
  | 'assign_member'
  | 'add_label'
  | 'remove_label'
  | 'move_to_next_cycle'
  | 'notify_member'
  | 'emit_webhook'
  | 'wake_mcp_agent'
  | 'create_subtasks_from_template'
  | 'vy_triage_suggest'
  | 'vy_summarize_thread'
  | 'vy_draft_subtasks'
  | 'vy_draft_release_notes'
  | 'vy_draft_portal_reply';

export interface ProjectAutomationMemberOption {
  userId: string;
  displayName?: string | null;
  email?: string | null;
}

export interface ProjectAutomationCycleOption {
  id: string;
  name: string;
  status: string;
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
  }
}

export function ProjectAutomationsDialog({
  open,
  onOpenChange,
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
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  canManage: boolean;
  canWrite: boolean;
  columns: readonly ProjectColumn[];
  labels: readonly ProjectLabel[];
  members: readonly ProjectAutomationMemberOption[];
  cycles: readonly ProjectAutomationCycleOption[];
  customFields: readonly ProjectCustomField[];
  milestones: readonly ProjectMilestone[];
  initialTab?: AutomationsTab;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const formId = useId();

  const [tab, setTab] = useState<AutomationsTab>(initialTab);
  const [formError, setFormError] = useState<string | null>(null);

  // Vy NL rule drafter state
  const [vyPrompt, setVyPrompt] = useState('');
  const [vyAiNotice, setVyAiNotice] = useState<string | null>(null);
  const [vyDraft, setVyDraft] = useState<ProjectAutomationRuleDraft | null>(null);

  // Tier 1 deterministic builder state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [triggerEvent, setTriggerEvent] = useState<ProjectAutomationTriggerEvent>('task.created');
  const [condField, setCondField] = useState<string>('');
  const [condOp, setCondOp] = useState<ProjectAutomationCondition['op']>('eq');
  const [condValue, setCondValue] = useState<string>('');
  const [condCustomFieldId, setCondCustomFieldId] = useState<string>(customFields[0]?.id ?? '');
  const [actionType, setActionType] = useState<BuilderActionType>('set_priority');
  const [actionStatus, setActionStatus] = useState<(typeof PROJECT_AUTOMATION_TASK_STATUSES)[number]>('in_progress');
  const [actionColumnId, setActionColumnId] = useState<string>(columns[0]?.id ?? '');
  const [actionPriority, setActionPriority] = useState<ProjectTaskPriority>('high');
  const [actionLabelId, setActionLabelId] = useState<string>(labels[0]?.id ?? '');
  const [actionUserId, setActionUserId] = useState<string>(members[0]?.userId ?? '');
  const [notifyTarget, setNotifyTarget] = useState<'assignee' | 'creator' | 'project_owner' | 'specific_member'>('project_owner');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [subtaskTitlesRaw, setSubtaskTitlesRaw] = useState('');
  const [decisionNotes, setDecisionNotes] = useState<Record<string, string>>({});

  const rulesQuery = useQuery({
    ...orpc.projects.automations.rulesList.queryOptions({ input: { projectId } }),
    enabled: open,
  });
  const proposalsQuery = useQuery({
    ...orpc.projects.automations.proposalsList.queryOptions({ input: { projectId, limit: 100 } }),
    enabled: open,
  });
  const runsQuery = useQuery({
    ...orpc.projects.automations.runsList.queryOptions({ input: { projectId, limit: 100 } }),
    enabled: open,
  });

  const rules = rulesQuery.data?.rules ?? [];
  const proposals = proposalsQuery.data?.proposals ?? [];
  const runs = runsQuery.data?.runs ?? [];
  const enabledCount = rulesQuery.data?.enabledCount ?? rules.filter((r) => r.enabled).length;
  const maxRules = rulesQuery.data?.maxRules ?? PROJECT_AUTOMATION_RULES_ENABLED_MAX;
  const pendingCount = proposals.filter((p) => p.status === 'pending').length;
  const atLimit = ruleEnabledLimitReached(rules);

  const createRule = useMutation(
    orpc.projects.automations.ruleCreate.mutationOptions({
      onSuccess: () => {
        setName('');
        setDescription('');
        setWebhookUrl('');
        setSubtaskTitlesRaw('');
        setCondValue('');
        setFormError(null);
        setVyDraft(null);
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
      onSuccess: () => {
        void invalidateAutomationQueries();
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
      if (res.ai === 'used' && res.draft) {
        setVyDraft(res.draft);
        setVyAiNotice(null);
      } else {
        setVyDraft(null);
        if (res.ai !== 'used') {
          setVyAiNotice(t(`automations.vyDraft.aiState.${res.ai}`));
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

  const buildRuleAction = (): ProjectAutomationAction | null => {
    switch (actionType) {
      case 'set_priority':
        return { type: 'set_priority', priority: actionPriority };
      case 'set_status':
        return { type: 'set_status', status: actionStatus };
      case 'set_column':
        return actionColumnId ? { type: 'set_column', columnId: actionColumnId } : null;
      case 'assign_member':
        return { type: 'assign_member', userId: actionUserId || null };
      case 'add_label':
        return actionLabelId ? { type: 'add_label', labelId: actionLabelId } : null;
      case 'remove_label':
        return actionLabelId ? { type: 'remove_label', labelId: actionLabelId } : null;
      case 'move_to_next_cycle':
        return { type: 'move_to_next_cycle' };
      case 'notify_member':
        return {
          type: 'notify_member',
          target: notifyTarget,
          ...(notifyTarget === 'specific_member' && actionUserId ? { userId: actionUserId } : {}),
        };
      case 'emit_webhook': {
        const clean = normalizeSafeHttpsAutomationUrl(webhookUrl);
        if (!clean) {
          setFormError(t('automations.form.webhookUrlPlaceholder'));
          return null;
        }
        return { type: 'emit_webhook', url: clean };
      }
      case 'wake_mcp_agent':
        return { type: 'wake_mcp_agent', grantId: null };
      case 'create_subtasks_from_template': {
        const titles = subtaskTitlesRaw
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .slice(0, PROJECT_AUTOMATION_SUBTASKS_MAX);
        if (titles.length === 0) return null;
        return { type: 'create_subtasks_from_template', titles };
      }
      case 'vy_triage_suggest':
      case 'vy_summarize_thread':
      case 'vy_draft_subtasks':
      case 'vy_draft_release_notes':
      case 'vy_draft_portal_reply':
        return { type: actionType };
    }
  };

  const handleCreateRule = (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    if (!trimmedName) return;
    const builtAction = buildRuleAction();
    if (!builtAction) return;

    const conditions: ProjectAutomationCondition[] = [];
    if (condField && conditions.length < PROJECT_AUTOMATION_CONDITIONS_MAX) {
      const fKey = condField as ProjectAutomationCondition['field'];
      const needsNoValue = condOp === 'is_set' || condOp === 'is_empty';
      const parsedVal =
        needsNoValue
          ? undefined
          : fKey === 'overdue_days'
            ? Number(condValue || 0)
            : condOp === 'in' || condOp === 'not_in'
              ? condValue
                  .split(',')
                  .map((v) => v.trim())
                  .filter(Boolean)
              : condValue.trim();

      if (fKey === 'custom_field') {
        if (condCustomFieldId) {
          conditions.push({ field: 'custom_field', op: condOp, customFieldId: condCustomFieldId, ...(parsedVal !== undefined ? { value: parsedVal } : {}) });
        }
      } else {
        conditions.push({ field: fKey, op: condOp, ...(parsedVal !== undefined ? { value: parsedVal } : {}) });
      }
    }

    createRule.mutate({
      projectId,
      name: trimmedName,
      description: description.trim() || null,
      triggerEvent,
      conditions,
      actions: [builtAction],
      enabled: !atLimit,
      aiDrafted: false,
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
      conditions: vyDraft.conditions,
      actions: vyDraft.actions,
      enabled: !atLimit,
      aiDrafted: true,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const busyError =
    formError ||
    ((createRule.error ?? updateRule.error ?? deleteRule.error ?? approveProposal.error ?? rejectProposal.error ?? rulesQuery.error)
      ? errorMessage(
          createRule.error ??
            updateRule.error ??
            deleteRule.error ??
            approveProposal.error ??
            rejectProposal.error ??
            rulesQuery.error,
        )
      : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="project-automations-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <ProjectIcon name="repeat" className="size-4" />
              <span>{t('automations.dialogTitle')}</span>
            </span>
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
          </DialogTitle>
          <DialogDescription>{t('automations.dialogDesc')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap gap-1.5 border-b border-border pb-2" role="tablist">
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
              {canManage && (
                <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex items-center gap-1.5">
                    <ProjectIcon name="sparkles" className="size-4 text-primary" />
                    <h3 className="text-sm font-semibold text-foreground">{t('automations.vyDraft.heading')}</h3>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('automations.vyDraft.hint')}</p>
                  <div className="space-y-2">
                    <Label htmlFor="vy-rule-prompt-input">{t('automations.vyDraft.promptLabel')}</Label>
                    <Textarea
                      id="vy-rule-prompt-input"
                      value={vyPrompt}
                      onChange={(e) => setVyPrompt(e.target.value)}
                      placeholder={t('automations.vyDraft.promptPlaceholder')}
                      maxLength={1000}
                      rows={2}
                      data-testid="automations-vy-prompt-input"
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <AiActionButton
                      aiModule="projects"
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 sm:min-h-9"
                      disabled={draftWithVy.isPending || vyPrompt.trim().length === 0}
                      onClick={() => {
                        setVyAiNotice(null);
                        draftWithVy.mutate(vyPrompt.trim());
                      }}
                      data-testid="automations-vy-draft-btn"
                    >
                      <ProjectIcon name="sparkles" className="size-3.5" />
                      <span>{draftWithVy.isPending ? t('automations.vyDraft.askingBtn') : t('automations.vyDraft.askBtn')}</span>
                    </AiActionButton>
                  </div>
                  {vyAiNotice && (
                    <p className="text-xs text-muted-foreground" data-testid="automations-vy-ai-notice">
                      {vyAiNotice}
                    </p>
                  )}
                  {vyDraft && (
                    <div className="space-y-2 rounded-md border border-border bg-card p-3" data-testid="automations-vy-draft-preview">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-foreground">{t('automations.vyDraft.previewBanner')}</span>
                        <AiWrittenBadge actorOrigin="mcp" tainted />
                      </div>
                      <p className="text-sm font-medium text-foreground">{vyDraft.name}</p>
                      {vyDraft.reason && <p className="text-xs text-muted-foreground">{vyDraft.reason}</p>}
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <Badge variant="outline">{triggerTranslation(t, vyDraft.triggerEvent)}</Badge>
                        {vyDraft.actions.map((act, idx) => (
                          <Badge key={idx} variant="secondary">
                            {t(`automations.actions.${act.type}`)}
                          </Badge>
                        ))}
                      </div>
                      <div className="flex flex-wrap gap-2 pt-1">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          disabled={createRule.isPending}
                          onClick={handleSaveVyDraft}
                          data-testid="automations-vy-save-draft-btn"
                        >
                          {t('automations.vyDraft.saveRuleBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 sm:min-h-9"
                          onClick={() => setVyDraft(null)}
                        >
                          {t('automations.vyDraft.discardBtn')}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {canManage && (
                <form id={formId} onSubmit={handleCreateRule} className="space-y-3 rounded-lg border border-border bg-card p-3">
                  <h3 className="text-sm font-semibold text-foreground">{t('automations.form.createHeading')}</h3>
                  {atLimit && <p className="text-xs text-muted-foreground">{t('automations.capHint')}</p>}
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-name`}>{t('automations.form.nameLabel')}</Label>
                      <Input
                        id={`${formId}-name`}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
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
                        onChange={(e) => setTriggerEvent(e.target.value as ProjectAutomationTriggerEvent)}
                        data-testid="automations-rule-trigger-select"
                      >
                        {PROJECT_AUTOMATION_TRIGGER_EVENTS.map((ev) => (
                          <NativeSelectOption key={ev} value={ev}>
                            {triggerTranslation(t, ev)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label htmlFor={`${formId}-desc`}>{t('automations.form.descriptionLabel')}</Label>
                    <Input
                      id={`${formId}-desc`}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      placeholder={t('automations.form.descriptionPlaceholder')}
                      maxLength={PROJECT_AUTOMATION_RULE_DESCRIPTION_MAX}
                    />
                  </div>

                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-cond-field`}>{t('automations.form.conditionFieldLabel')}</Label>
                      <NativeSelect
                        id={`${formId}-cond-field`}
                        value={condField}
                        onChange={(e) => setCondField(e.target.value)}
                      >
                        <NativeSelectOption value="">{t('automations.form.conditionNone')}</NativeSelectOption>
                        {(
                          [
                            'status',
                            'priority',
                            'column_id',
                            'label_id',
                            'cycle_id',
                            'milestone_id',
                            'issue_type',
                            'overdue_days',
                            'custom_field',
                          ] as const
                        ).map((cfKey) => (
                          <NativeSelectOption key={cfKey} value={cfKey}>
                            {t(`automations.conditionFields.${cfKey}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    {condField && (
                      <>
                        <div className="space-y-1">
                          <Label htmlFor={`${formId}-cond-op`}>{t('automations.form.conditionOpLabel')}</Label>
                          <NativeSelect
                            id={`${formId}-cond-op`}
                            value={condOp}
                            onChange={(e) => setCondOp(e.target.value as ProjectAutomationCondition['op'])}
                          >
                            {(['eq', 'neq', 'gte', 'lte', 'is_set', 'is_empty'] as const).map((opKey) => (
                              <NativeSelectOption key={opKey} value={opKey}>
                                {t(`automations.conditionOps.${opKey}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`${formId}-cond-val`}>{t('automations.form.conditionValueLabel')}</Label>
                          {condField === 'custom_field' ? (
                            <div className="flex gap-1">
                              <NativeSelect
                                aria-label={t('automations.conditionFields.custom_field')}
                                value={condCustomFieldId}
                                onChange={(e) => setCondCustomFieldId(e.target.value)}
                              >
                                {customFields.map((cf) => (
                                  <NativeSelectOption key={cf.id} value={cf.id}>
                                    {cf.name}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                              <Input
                                id={`${formId}-cond-val`}
                                value={condValue}
                                onChange={(e) => setCondValue(e.target.value)}
                              />
                            </div>
                          ) : condField === 'column_id' ? (
                            <NativeSelect id={`${formId}-cond-val`} value={condValue} onChange={(e) => setCondValue(e.target.value)}>
                              <NativeSelectOption value="">...</NativeSelectOption>
                              {columns.map((c) => (
                                <NativeSelectOption key={c.id} value={c.id}>
                                  {c.name}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          ) : condField === 'cycle_id' ? (
                            <NativeSelect id={`${formId}-cond-val`} value={condValue} onChange={(e) => setCondValue(e.target.value)}>
                              <NativeSelectOption value="">...</NativeSelectOption>
                              {cycles.map((cy) => (
                                <NativeSelectOption key={cy.id} value={cy.id}>
                                  {cy.name}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          ) : condField === 'milestone_id' ? (
                            <NativeSelect id={`${formId}-cond-val`} value={condValue} onChange={(e) => setCondValue(e.target.value)}>
                              <NativeSelectOption value="">...</NativeSelectOption>
                              {milestones.map((m) => (
                                <NativeSelectOption key={m.id} value={m.id}>
                                  {m.name}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          ) : (
                            <Input
                              id={`${formId}-cond-val`}
                              value={condValue}
                              onChange={(e) => setCondValue(e.target.value)}
                              disabled={condOp === 'is_set' || condOp === 'is_empty'}
                            />
                          )}
                        </div>
                      </>
                    )}
                  </div>

                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-action`}>{t('automations.form.actionTypeLabel')}</Label>
                      <NativeSelect
                        id={`${formId}-action`}
                        value={actionType}
                        onChange={(e) => setActionType(e.target.value as BuilderActionType)}
                        data-testid="automations-rule-action-select"
                      >
                        {(
                          [
                            'set_priority',
                            'set_status',
                            'set_column',
                            'assign_member',
                            'add_label',
                            'remove_label',
                            'move_to_next_cycle',
                            'create_subtasks_from_template',
                            'notify_member',
                            'emit_webhook',
                            'wake_mcp_agent',
                            'vy_triage_suggest',
                            'vy_summarize_thread',
                            'vy_draft_subtasks',
                            'vy_draft_release_notes',
                            'vy_draft_portal_reply',
                          ] as const
                        ).map((actKey) => (
                          <NativeSelectOption key={actKey} value={actKey}>
                            {t(`automations.actions.${actKey}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    {actionType === 'set_priority' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-priority`}>{t('automations.form.actionPriorityLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-priority`}
                          value={actionPriority}
                          onChange={(e) => setActionPriority(e.target.value as ProjectTaskPriority)}
                        >
                          {PROJECT_TASK_PRIORITIES.map((p) => (
                            <NativeSelectOption key={p} value={p}>
                              {p}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {actionType === 'set_status' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-status`}>{t('automations.form.actionStatusLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-status`}
                          value={actionStatus}
                          onChange={(e) => setActionStatus(e.target.value as (typeof PROJECT_AUTOMATION_TASK_STATUSES)[number])}
                        >
                          {PROJECT_AUTOMATION_TASK_STATUSES.map((st) => (
                            <NativeSelectOption key={st} value={st}>
                              {st}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {actionType === 'set_column' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-column`}>{t('automations.form.actionColumnLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-column`}
                          value={actionColumnId}
                          onChange={(e) => setActionColumnId(e.target.value)}
                        >
                          {columns.map((c) => (
                            <NativeSelectOption key={c.id} value={c.id}>
                              {c.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {(actionType === 'add_label' || actionType === 'remove_label') && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-label`}>{t('automations.form.actionLabelLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-label`}
                          value={actionLabelId}
                          onChange={(e) => setActionLabelId(e.target.value)}
                        >
                          {labels.map((l) => (
                            <NativeSelectOption key={l.id} value={l.id}>
                              {l.name}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {actionType === 'assign_member' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-assignee`}>{t('automations.form.actionAssigneeLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-assignee`}
                          value={actionUserId}
                          onChange={(e) => setActionUserId(e.target.value)}
                        >
                          {members.map((m) => (
                            <NativeSelectOption key={m.userId} value={m.userId}>
                              {m.displayName ?? m.email ?? m.userId}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    {actionType === 'notify_member' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-notify`}>{t('automations.form.actionNotifyTargetLabel')}</Label>
                        <NativeSelect
                          id={`${formId}-act-notify`}
                          value={notifyTarget}
                          onChange={(e) =>
                            setNotifyTarget(e.target.value as 'assignee' | 'creator' | 'project_owner' | 'specific_member')
                          }
                        >
                          {(['assignee', 'creator', 'project_owner', 'specific_member'] as const).map((nt) => (
                            <NativeSelectOption key={nt} value={nt}>
                              {t(`automations.notifyTargets.${nt}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                        {notifyTarget === 'specific_member' && (
                          <NativeSelect
                            aria-label={t('automations.form.actionSpecificMemberLabel')}
                            value={actionUserId}
                            onChange={(e) => setActionUserId(e.target.value)}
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

                    {actionType === 'emit_webhook' && (
                      <div className="space-y-1">
                        <Label htmlFor={`${formId}-act-webhook`}>{t('automations.form.actionWebhookUrlLabel')}</Label>
                        <Input
                          id={`${formId}-act-webhook`}
                          value={webhookUrl}
                          onChange={(e) => setWebhookUrl(e.target.value)}
                          placeholder={t('automations.form.webhookUrlPlaceholder')}
                        />
                      </div>
                    )}

                    {actionType === 'wake_mcp_agent' && (
                      <div className="space-y-1">
                        <Label>{t('automations.form.actionGrantLabel')}</Label>
                        <p className="text-xs text-muted-foreground">{t('automations.form.actionGrantAuto')}</p>
                      </div>
                    )}
                  </div>

                  {actionType === 'create_subtasks_from_template' && (
                    <div className="space-y-1">
                      <Label htmlFor={`${formId}-act-subtasks`}>{t('automations.form.actionSubtaskTitlesLabel')}</Label>
                      <Textarea
                        id={`${formId}-act-subtasks`}
                        value={subtaskTitlesRaw}
                        onChange={(e) => setSubtaskTitlesRaw(e.target.value)}
                        rows={2}
                      />
                    </div>
                  )}

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      className="min-h-11 sm:min-h-9"
                      disabled={createRule.isPending || name.trim().length === 0}
                      data-testid="automations-rule-create-btn"
                    >
                      <ProjectIcon name="plus" className="size-3.5" />
                      <span>{createRule.isPending ? t('automations.form.savingBtn') : t('automations.form.saveBtn')}</span>
                    </Button>
                  </div>
                </form>
              )}

              {rulesQuery.isLoading ? (
                <ListSkeleton rows={3} />
              ) : rules.length === 0 ? (
                <Empty title={t('automations.form.empty')} compact />
              ) : (
                <ul className="space-y-2" data-testid="automations-rules-list">
                  {rules.map((rule) => (
                    <li
                      key={rule.id}
                      className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border bg-card p-3"
                      data-testid={`automation-rule-item-${rule.id}`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-foreground">{rule.name}</span>
                          <Badge variant={rule.enabled ? 'success' : 'secondary'}>
                            {rule.enabled ? t('automations.form.enabledBadge') : t('automations.form.disabledBadge')}
                          </Badge>
                          {rule.aiDrafted && <Badge variant="proposal">{t('automations.form.aiDraftedBadge')}</Badge>}
                        </div>
                        {rule.description && <p className="text-xs text-muted-foreground">{rule.description}</p>}
                        <div className="flex flex-wrap gap-1.5 text-xs">
                          <Badge variant="outline">{triggerTranslation(t, rule.triggerEvent)}</Badge>
                          {rule.actions.map((act, idx) => (
                            <Badge key={idx} variant="secondary">
                              {t(`automations.actions.${act.type}`)}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      {canManage && (
                        <div className="flex items-center gap-1.5">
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
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {tab === 'proposals' && (
            <div className="space-y-3">
              {canWrite && (
                <div className="flex justify-end">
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
                </div>
              )}

              {proposalsQuery.isLoading ? (
                <ListSkeleton rows={3} />
              ) : proposals.length === 0 ? (
                <Empty title={t('automations.proposals.empty')} compact />
              ) : (
                <ul className="space-y-2.5" data-testid="automations-proposals-list">
                  {proposals.map((prop) => {
                    const previewLines = formatProposalPayloadPreview(prop);
                    const needsVy = prop.payload.needsVyGeneration === true;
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
                        {prop.reason && <p className="text-xs text-muted-foreground">{prop.reason}</p>}
                        {needsVy && previewLines.length === 0 && (
                          <p className="text-xs text-muted-foreground">{t('automations.proposals.needsVyHint')}</p>
                        )}
                        {previewLines.length > 0 && (
                          <div className="space-y-1 rounded border border-border bg-muted/25 p-2 text-xs text-foreground">
                            {previewLines.map((line, i) => (
                              <p key={i} className="whitespace-pre-wrap">
                                {line}
                              </p>
                            ))}
                          </div>
                        )}
                        {prop.decisionNote && (
                          <p className="text-xs text-muted-foreground">{prop.decisionNote}</p>
                        )}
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
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 sm:min-h-9"
                              disabled={approveProposal.isPending}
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
            <div className="space-y-2">
              {runsQuery.isLoading ? (
                <ListSkeleton rows={3} />
              ) : runs.length === 0 ? (
                <Empty title={t('automations.runs.empty')} compact />
              ) : (
                <ul className="space-y-2" data-testid="automations-runs-list">
                  {runs.map((run) => (
                    <li
                      key={run.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-2.5 text-xs"
                      data-testid={`automation-run-item-${run.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={badgeVariantForRunStatus(run.status)}>
                          {t(`automations.runs.status.${run.status}`)}
                        </Badge>
                        <Badge variant="outline">{triggerTranslation(t, run.triggerEvent)}</Badge>
                        <Badge variant="secondary" className="tabular-nums">
                          {t('automations.runs.depthBadge', { depth: String(run.depth) })}
                        </Badge>
                        {run.errorCode && <span className="font-mono text-muted-foreground">{run.errorCode}</span>}
                      </div>
                      <span className="text-muted-foreground">{f.dateTime(run.createdAt)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
