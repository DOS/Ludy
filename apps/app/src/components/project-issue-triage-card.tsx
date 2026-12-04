// SPDX-License-Identifier: AGPL-3.0-only
// Reusable explicit-click Vy issue triage & duplicate suggestion trigger + transient proposal card (#6341, ADR-0064).
// Used in both task creation composers (QuickAddTask, CreateProjectTaskWithTemplateDialog) and task editing (EditProjectTaskDialog).
// Never auto-fires on dialog open or keystroke; uses semantic @ludy/ui tokens only and >= 44px (min-h-11) mobile touch targets.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  ProjectIssueTriageProposal,
  ProjectIssueTriageSuggestInput,
  ProjectIssueTriageSuggestResult,
  ProjectTaskIssueType,
  ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { AiActionButton } from './ai-action-button.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  ISSUE_TYPE_BADGE_VARIANT,
  ISSUE_TYPE_ICON_NAME,
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_LABEL_TONE,
  taskStatusVariant,
} from '../lib/projects.ts';
import { taskTitleText } from '../lib/task-title.ts';

export interface ProjectIssueTriageApplySelection {
  issueType?: ProjectTaskIssueType | undefined;
  priority?: ProjectTaskPriority | undefined;
  labelIds: string[];
}

export interface ProjectIssueTriageSelectionState {
  selectIssueType: boolean;
  selectPriority: boolean;
  selectedLabelIds: string[];
}

export function hasValidIssueTriageDraftTitle(title: string | undefined): boolean {
  return (title?.trim().length ?? 0) > 0;
}

export function buildInitialTriageSelection(
  proposal: Pick<ProjectIssueTriageProposal, 'issueType' | 'priority' | 'labels'>,
): ProjectIssueTriageSelectionState {
  return {
    selectIssueType: proposal.issueType !== null,
    selectPriority: proposal.priority !== null,
    selectedLabelIds: proposal.labels.map((label) => label.id),
  };
}

export function hasSelectableProposalFields(
  proposal: Pick<ProjectIssueTriageProposal, 'issueType' | 'priority' | 'labels'>,
): boolean {
  return proposal.issueType !== null || proposal.priority !== null || proposal.labels.length > 0;
}

export interface ProjectIssueTriageCardProps {
  slug?: string | undefined;
  projectId?: string | undefined;
  taskId?: string | undefined;
  draftTitle?: string | undefined;
  draftDescription?: string | null | undefined;
  canSuggest?: boolean | undefined;
  applying?: boolean | undefined;
  resetKey?: string | number | undefined;
  onApply: (selection: ProjectIssueTriageApplySelection) => Promise<void> | void;
  testIdPrefix?: string | undefined;
}

export function ProjectIssueTriageCard({
  slug,
  projectId,
  taskId,
  draftTitle,
  draftDescription,
  canSuggest = true,
  applying = false,
  resetKey,
  onApply,
  testIdPrefix = 'issue-ai-triage',
}: ProjectIssueTriageCardProps) {
  const t = useTranslations('projects.softwareMeta.aiTriage');
  const tm = useTranslations('projects.softwareMeta');
  const tp = useTranslations('projects');
  const tt = useTranslations('tasks');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const [result, setResult] = useState<ProjectIssueTriageSuggestResult | null>(null);
  const [selectIssueType, setSelectIssueType] = useState(false);
  const [selectPriority, setSelectPriority] = useState(false);
  const [selectedLabelIds, setSelectedLabelIds] = useState<string[]>([]);
  const [appliedState, setAppliedState] = useState(false);

  const suggestMutation = useMutation({
    mutationFn: (input: ProjectIssueTriageSuggestInput) => orpc.projects.issue.triageSuggest.call(input),
    onSuccess: (next) => {
      setResult(next);
      setAppliedState(false);
      if (next.ai === 'used' && next.proposal) {
        const initial = buildInitialTriageSelection(next.proposal);
        setSelectIssueType(initial.selectIssueType);
        setSelectPriority(initial.selectPriority);
        setSelectedLabelIds(initial.selectedLabelIds);
      } else {
        setSelectIssueType(false);
        setSelectPriority(false);
        setSelectedLabelIds([]);
      }
    },
  });

  useEffect(() => {
    setResult(null);
    setSelectIssueType(false);
    setSelectPriority(false);
    setSelectedLabelIds([]);
    setAppliedState(false);
    suggestMutation.reset();
  }, [taskId, resetKey]);

  const isDraftMode = taskId === undefined;
  const triggerDisabled =
    !canSuggest ||
    !projectId ||
    (isDraftMode && !hasValidIssueTriageDraftTitle(draftTitle)) ||
    suggestMutation.isPending ||
    applying;

  function handleTriggerClick() {
    if (triggerDisabled || !projectId) return;
    if (taskId) {
      suggestMutation.mutate({ projectId, taskId, language });
      return;
    }
    const cleanTitle = draftTitle?.trim() ?? '';
    if (!cleanTitle) return;
    const cleanDesc = draftDescription?.trim();
    suggestMutation.mutate({
      projectId,
      title: cleanTitle,
      ...(cleanDesc ? { description: cleanDesc } : {}),
      language,
    });
  }

  function handleToggleLabel(labelId: string, checked: boolean) {
    setSelectedLabelIds((prev) => {
      if (checked) return prev.includes(labelId) ? prev : [...prev, labelId];
      return prev.filter((id) => id !== labelId);
    });
  }

  function handleDismiss() {
    setResult(null);
    setSelectIssueType(false);
    setSelectPriority(false);
    setSelectedLabelIds([]);
    setAppliedState(false);
  }

  const proposal = result?.ai === 'used' ? result.proposal : null;
  const selectableFields = proposal ? hasSelectableProposalFields(proposal) : false;
  const selectionIssueType = proposal && selectIssueType && proposal.issueType !== null ? proposal.issueType : undefined;
  const selectionPriority = proposal && selectPriority && proposal.priority !== null ? proposal.priority : undefined;
  const selectionLabelIds = proposal
    ? proposal.labels.filter((label) => selectedLabelIds.includes(label.id)).map((label) => label.id)
    : [];
  const nothingSelected =
    selectionIssueType === undefined && selectionPriority === undefined && selectionLabelIds.length === 0;

  async function handleApply() {
    if (!proposal || nothingSelected || applying) return;
    try {
      await onApply({
        ...(selectionIssueType !== undefined ? { issueType: selectionIssueType } : {}),
        ...(selectionPriority !== undefined ? { priority: selectionPriority } : {}),
        labelIds: selectionLabelIds,
      });
      setAppliedState(true);
    } catch {
      // Caller mutation displays its own error state; avoid unhandled promise rejection.
    }
  }

  return (
    <div className="space-y-2" data-testid={`${testIdPrefix}-container`}>
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          aiModule="projects"
          type="button"
          variant="outline"
          size="sm"
          disabled={triggerDisabled}
          loading={suggestMutation.isPending}
          onClick={handleTriggerClick}
          className="min-h-11 gap-1.5 text-xs"
          data-testid={`${testIdPrefix}-trigger`}
        >
          <ProjectIcon name="sparkles" className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{suggestMutation.isPending ? t('suggesting') : t('suggestButton')}</span>
        </AiActionButton>
        {appliedState && (
          <span className="text-xs font-medium text-muted-foreground" data-testid={`${testIdPrefix}-applied`}>
            {t('appliedToast')}
          </span>
        )}
      </div>

      {suggestMutation.isError && (
        <Alert variant="destructive" data-testid={`${testIdPrefix}-error`}>
          <AlertDescription className="text-xs">{errorMessage(suggestMutation.error)}</AlertDescription>
        </Alert>
      )}

      {result && (result.ai !== 'used' || result.proposal === null) && (
        <Alert data-testid={`${testIdPrefix}-state-${result.ai}`}>
          <AlertDescription className="text-xs text-muted-foreground">
            {t(`states.${result.ai === 'used' ? 'empty' : result.ai}`)}
          </AlertDescription>
        </Alert>
      )}

      {proposal && (
        <div
          className="space-y-2.5 rounded-lg border border-border bg-card p-3"
          role="region"
          aria-label={t('proposalHeading')}
          data-testid={`${testIdPrefix}-proposal`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <ProjectIcon name="sparkles" className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              <span>{t('proposalHeading')}</span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 px-2.5 text-xs text-muted-foreground"
              onClick={handleDismiss}
              data-testid={`${testIdPrefix}-dismiss`}
            >
              {t('dismissButton')}
            </Button>
          </div>

          {selectableFields && (
            <div className="flex flex-wrap gap-2">
              {proposal.issueType !== null && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs">
                  <Checkbox
                    checked={selectIssueType}
                    onCheckedChange={(checked) => setSelectIssueType(Boolean(checked))}
                    aria-label={t('toggleIssueTypeAria')}
                    data-testid={`${testIdPrefix}-toggle-issue-type`}
                  />
                  <span className="text-muted-foreground">{t('issueTypeLabel')}:</span>
                  <Badge
                    variant={proposal.issueType === 'task' ? 'outline' : ISSUE_TYPE_BADGE_VARIANT[proposal.issueType]}
                    className="gap-1"
                  >
                    {proposal.issueType !== 'task' && (
                      <ProjectIcon name={ISSUE_TYPE_ICON_NAME[proposal.issueType]} className="h-3 w-3" aria-hidden="true" />
                    )}
                    {tm(`issueTypes.${proposal.issueType}`)}
                  </Badge>
                </label>
              )}

              {proposal.priority !== null && (
                <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs">
                  <Checkbox
                    checked={selectPriority}
                    onCheckedChange={(checked) => setSelectPriority(Boolean(checked))}
                    aria-label={t('togglePriorityAria')}
                    data-testid={`${testIdPrefix}-toggle-priority`}
                  />
                  <span className="text-muted-foreground">{t('priorityLabel')}:</span>
                  <Badge
                    variant={proposal.priority === 'none' ? 'outline' : PRIORITY_BADGE_VARIANT[proposal.priority]}
                    className="gap-1"
                  >
                    {proposal.priority !== 'none' && (
                      <ProjectIcon name={PRIORITY_ICON_NAME[proposal.priority]} className="h-3 w-3" aria-hidden="true" />
                    )}
                    {tm(`priorities.${proposal.priority}`)}
                  </Badge>
                </label>
              )}
            </div>
          )}

          {proposal.labels.length > 0 && (
            <div className="space-y-1">
              <div className="text-xs font-medium text-muted-foreground">{t('labelsHeading')}</div>
              <div className="flex flex-wrap gap-1.5">
                {proposal.labels.map((label) => (
                  <label
                    key={label.id}
                    className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs"
                  >
                    <Checkbox
                      checked={selectedLabelIds.includes(label.id)}
                      onCheckedChange={(checked) => handleToggleLabel(label.id, Boolean(checked))}
                      aria-label={t('toggleLabelAria', { name: label.name })}
                      data-testid={`${testIdPrefix}-toggle-label-${label.id}`}
                    />
                    <Badge variant="outline" className={PROJECT_LABEL_TONE[label.colorToken]}>
                      {label.name}
                    </Badge>
                  </label>
                ))}
              </div>
            </div>
          )}

          {proposal.reason && (
            <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-reason`}>
              <span className="font-medium text-foreground">{t('reasonHeading')}: </span>
              {proposal.reason}
            </p>
          )}

          <div className="space-y-1">
            <div className="text-xs font-medium text-muted-foreground">{t('duplicatesHeading')}</div>
            {proposal.possibleDuplicates.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-duplicates-empty`}>
                {t('duplicatesEmpty')}
              </p>
            ) : (
              <ul className="space-y-1" data-testid={`${testIdPrefix}-duplicates-list`}>
                {proposal.possibleDuplicates.slice(0, 3).map((dup) => {
                  const displayTitle = taskTitleText({ title: dup.title, tainted: dup.tainted });
                  const inner = (
                    <>
                      <span className="flex min-w-0 items-center gap-1.5">
                        {dup.taskKey && (
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{dup.taskKey}</span>
                        )}
                        <span className="truncate font-medium">{displayTitle}</span>
                        {dup.tainted && (
                          <Badge variant="warning" className="h-5 px-1.5 text-[11px]">
                            {tp('task.tainted')}
                          </Badge>
                        )}
                      </span>
                      <Badge variant={taskStatusVariant(dup.status)} className="shrink-0">
                        {tt(`status.${dup.status}`)}
                      </Badge>
                    </>
                  );

                  return (
                    <li key={dup.taskId}>
                      {slug ? (
                        <Link
                          to="/o/$slug/tasks/$id"
                          params={{ slug, id: dup.taskId }}
                          aria-label={t('openDuplicateAria', { title: displayTitle })}
                          className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground transition-colors hover:bg-muted/60 hover:text-link focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                          data-testid={`${testIdPrefix}-duplicate-${dup.taskId}`}
                        >
                          {inner}
                        </Link>
                      ) : (
                        <div
                          className="flex min-h-11 items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground"
                          data-testid={`${testIdPrefix}-duplicate-${dup.taskId}`}
                        >
                          {inner}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {selectableFields && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                disabled={applying || nothingSelected}
                loading={applying}
                onClick={() => void handleApply()}
                data-testid={`${testIdPrefix}-apply`}
              >
                {applying ? t('applying') : t('applyButton')}
              </Button>
              {nothingSelected && (
                <span className="text-xs text-muted-foreground">{t('nothingSelectedHint')}</span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
