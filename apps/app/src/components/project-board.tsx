// SPDX-License-Identifier: AGPL-3.0-only
// Kanban board and responsive compact list view for a project (#2591, ADR-0048).
import {
  buildProjectGitBranchName,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_STORY_POINTS_MAX,
  PROJECT_TASK_STORY_POINTS_MIN,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectIssueTemplate,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type DragEvent, type FormEvent, type KeyboardEvent, type MutableRefObject } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import '../styles/projects-motion.css';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import {
  InlineAssigneeEditor,
  InlineDueDateEditor,
  InlineMilestoneEditor,
  InlinePopoverSelect,
  InlinePriorityEditor,
  InlineStatusEditor,
  InlineTitleEditor,
  STATUS_DOT_CLASS as COLUMN_DOT_CLASS,
} from './project-inline-meta-editors.tsx';
import { applyIssueTemplateTitle } from './project-issue-templates-dialog.tsx';
import {
  ProjectIssueTriageCard,
  hasValidIssueTriageDraftTitle,
  type ProjectIssueTriageApplySelection,
} from './project-issue-triage-card.tsx';
import { ProjectTaskLabelsSelector } from './project-labels-dialog.tsx';
import {
  ProjectCustomFieldCardPills,
  ProjectListInlineCustomFieldCell,
} from './project-custom-fields-dialog.tsx';
import {
  ciStateMessageKey,
  gitProviderDisplayName,
  githubCiBadgeVariant,
  githubReviewBadgeVariant,
  reviewStateMessageKey,
  safeGitItemUrl,
  shortCommitSha,
} from './project-task-github-links.tsx';
import { TaskChecklistBadge, TaskChecklistEditor, hasBlankChecklistStep, normalizeChecklistSteps } from './task-checklist.tsx';
import { Empty } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { TASK_STATUSES, taskDueFromDay, type TaskStatus } from '../lib/agents.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { isOptimisticTaskPending } from '../lib/project-optimistic.ts';
import { isImeComposingEvent } from '../lib/project-board-shortcuts.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import {
  COLUMN_COLOR_DOT_CLASS,
  ISSUE_TYPE_BADGE_VARIANT,
  ISSUE_TYPE_ICON_NAME,
  PRIORITY_ICON_NAME,
  PROJECT_LABEL_SWATCH,
  PROJECT_LABEL_TONE,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  groupBoardTasksByColumn,
  resolveBoardColumnId,
  type BoardBucket,
  type ProjectViewMode,
  type TaskPlacement,
} from '../lib/projects.ts';
import { seatOptionLabel } from './project-task-dialog.tsx';
import { shouldConfirmBlockedStatusMove } from './project-dependencies.tsx';
import { formatRecurrenceBadgeLabel } from './task-recurrence-control.tsx';
import { taskTitleText } from '../lib/task-title.ts';
import {
  DEFAULT_PROJECT_DISPLAY_PREFS,
  useCollapsedBoardColumns,
  useCollapsedBoardSwimlanes,
  useCollapsedListGroups,
  type ProjectDisplayPrefs,
} from '../lib/project-display-prefs.ts';
import {
  buildBoardSwimlanes,
  filterVisibleProjectTasks,
  groupTasksByField,
  taskGroupKeyForField,
  type TaskGroupBucket,
  type TaskGroupSeedPatch,
  type TaskGroupingContext,
} from '../lib/project-board-grouping.ts';

export type BoardColumnStatus = 'todo' | 'in_progress' | 'waiting' | 'in_review' | 'done';

function InlineRenameIcon({ className }: { className?: string | undefined }) {
  return (
    <svg
      viewBox="0 0 16 16"
      className={className ?? 'size-3.5'}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <path d="M3 4.25V3h10v1.25M8 3v10m-2.25 0h4.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function QuickAddTask({
  slug,
  projectId,
  status,
  columnId,
  seedPatch,
  quickAddTestId,
  seats,
  labels = [],
  milestones = [],
  issueTemplates = [],
  busy,
  onCreate,
}: {
  slug?: string | undefined;
  projectId?: string | undefined;
  status: BoardColumnStatus;
  columnId?: string | undefined;
  seedPatch?: TaskGroupSeedPatch | undefined;
  quickAddTestId?: string | undefined;
  seats: readonly ProjectSeat[];
  labels?: readonly ProjectLabel[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  issueTemplates?: readonly ProjectIssueTemplate[] | undefined;
  busy: boolean;
  onCreate: (
    input: {
      title: string;
      description?: string;
      assigneePositionId: string | null;
      due?: string;
      checklist?: TaskChecklistStep[];
      status: BoardColumnStatus;
      columnId?: string;
      priority?: ProjectTaskPriority;
      issueType?: ProjectTaskIssueType;
      milestoneId?: string | null;
      labelIds?: string[];
      templateId?: string;
    },
    done: () => void,
  ) => void;
}) {
  const t = useTranslations('projects');
  const rootAssignee = useRootAssigneeLabel();
  const seededStatus: BoardColumnStatus = seedPatch?.status ?? status;
  const seededAssignee = seedPatch?.assigneePositionId ?? '';
  const seededPriority: ProjectTaskPriority = seedPatch?.priority ?? 'none';
  const seededIssueType: ProjectTaskIssueType = seedPatch?.issueType ?? 'task';
  const seededMilestoneId = seedPatch?.milestoneId ?? '';
  const [open, setOpen] = useState(false);
  const [templateId, setTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignee, setAssignee] = useState(seededAssignee);
  const [dueOn, setDueOn] = useState('');
  const [priority, setPriority] = useState<ProjectTaskPriority>(seededPriority);
  const [issueType, setIssueType] = useState<ProjectTaskIssueType>(seededIssueType);
  const [milestoneId, setMilestoneId] = useState(seededMilestoneId);
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [checklist, setChecklist] = useState<TaskChecklistStep[]>([]);
  const [stepError, setStepError] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  const [showMore, setShowMore] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const resetFields = () => {
    setTemplateId('');
    setTitle('');
    setDescription('');
    setAssignee(seededAssignee);
    setDueOn('');
    setPriority(seededPriority);
    setIssueType(seededIssueType);
    setMilestoneId(seededMilestoneId);
    setLabelIds([]);
    setChecklist([]);
    setStepError(false);
    setResetCount((n) => n + 1);
    setShowMore(false);
  };

  const reset = () => {
    setOpen(false);
    resetFields();
    requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const handleSelectTemplate = (nextId: string) => {
    const prevTpl = issueTemplates.find((item) => item.id === templateId) ?? null;
    const nextTpl = issueTemplates.find((item) => item.id === nextId) ?? null;
    setTemplateId(nextId);
    setTitle((cur) => applyIssueTemplateTitle(cur, nextTpl, prevTpl?.titlePrefix ?? null));
    if (nextTpl) {
      setIssueType(nextTpl.issueType);
      setPriority(nextTpl.defaultPriority);
      setLabelIds([...nextTpl.defaultLabelIds]);
      if (nextTpl.bodyTemplate !== null) {
        setDescription((cur) =>
          cur.trim() === '' || cur === (prevTpl?.bodyTemplate ?? '') ? (nextTpl.bodyTemplate ?? '') : cur,
        );
      } else if (description === (prevTpl?.bodyTemplate ?? '')) {
        setDescription('');
      }
    } else {
      setIssueType(seededIssueType);
      setPriority(seededPriority);
      setLabelIds([]);
      if (description === (prevTpl?.bodyTemplate ?? '')) {
        setDescription('');
      }
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    if (hasBlankChecklistStep(checklist)) {
      setShowMore(true);
      setStepError(true);
      return;
    }
    const due = taskDueFromDay(dueOn, browserTimeZone());
    const nextChecklist = normalizeChecklistSteps(checklist);
    const trimmedDesc = description.trim();
    onCreate(
      {
        title: trimmed,
        ...(trimmedDesc || templateId ? { description: trimmedDesc } : {}),
        assigneePositionId: assignee || null,
        ...(due ? { due } : {}),
        ...(nextChecklist.length > 0 ? { checklist: nextChecklist } : {}),
        priority,
        issueType,
        ...(milestoneId ? { milestoneId } : seedPatch?.milestoneId === null ? { milestoneId: null } : {}),
        ...(labelIds.length > 0 || templateId ? { labelIds } : {}),
        ...(templateId ? { templateId } : {}),
        status: seededStatus,
        ...(columnId ? { columnId } : {}),
      },
      () => {
        resetFields();
        setOpen(false);
      },
    );
  };

  const onKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (isImeComposingEvent(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      reset();
    }
  };

  if (!open) {
    return (
      <button
        ref={triggerRef}
        type="button"
        data-testid={quickAddTestId ?? (columnId ? `quick-add-column-${columnId}` : `quick-add-${status}`)}
        onClick={() => setOpen(true)}
        className="flex min-h-11 w-full items-center gap-1.5 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-8"
      >
        <ProjectIcon name="plus" className="size-3.5" />
        <span>{t('board.quickAddTrigger')}</span>
      </button>
    );
  }

  return (
    <form
      onSubmit={submit}
      onKeyDown={onKeyDown}
      data-testid={
        quickAddTestId
          ? `${quickAddTestId}-form`
          : columnId
            ? `quick-add-form-column-${columnId}`
            : `quick-add-form-${status}`
      }
      className="space-y-2 rounded-lg border border-primary/40 bg-card p-2.5"
    >
      {issueTemplates.length > 0 && (
        <InlinePopoverSelect
          ariaLabel={t('softwareMeta.useTemplateLabel')}
          value={templateId}
          onValueChange={handleSelectTemplate}
          triggerTestId="quick-add-template-select"
          popoverTestId="quick-add-template-popover"
          optionTestIdPrefix="quick-add-template-option-"
          triggerClassName="w-full"
          popoverClassName="w-64"
          options={[
            { value: '', label: t('softwareMeta.useTemplateNone') },
            ...issueTemplates.map((tpl) => ({
              value: tpl.id,
              label: tpl.name,
              iconName: 'template' as const,
            })),
          ]}
        />
      )}
      <Input
        autoFocus
        required
        maxLength={300}
        aria-label={t('modals.taskTitleLabel')}
        placeholder={t('board.quickAddPlaceholder')}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        className="h-9 text-sm md:h-8"
      />
      {projectId && hasValidIssueTriageDraftTitle(title) && (
        <ProjectIssueTriageCard
          slug={slug}
          projectId={projectId}
          draftTitle={title}
          draftDescription={description}
          resetKey={`${open ? 'open' : 'closed'}-${resetCount}`}
          onApply={(selection: ProjectIssueTriageApplySelection) => {
            if (selection.priority !== undefined) setPriority(selection.priority);
            if (selection.issueType !== undefined) setIssueType(selection.issueType);
            if (selection.labelIds.length > 0) {
              setLabelIds((prev) => Array.from(new Set([...prev, ...selection.labelIds])).slice(0, PROJECT_TASK_LABELS_MAX));
            }
            setShowMore(true);
          }}
          testIdPrefix={columnId ? `quick-add-ai-triage-${columnId}` : `quick-add-ai-triage-${status}`}
        />
      )}
      {showMore && (
        <div className="grid gap-2">
          <InlinePopoverSelect
            ariaLabel={t('board.quickAddAssignee')}
            value={assignee}
            onValueChange={setAssignee}
            triggerTestId="quick-add-assignee-picker"
            popoverTestId="quick-add-assignee-popover"
            optionTestIdPrefix="quick-add-assignee-option-"
            triggerClassName="w-full"
            popoverClassName="w-60"
            options={[
              { value: '', label: rootAssignee, iconName: 'user' as const },
              ...seats
                .filter((s) => s.status !== 'archived')
                .map((seat) => ({
                  value: seat.id,
                  label: seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix')),
                  iconName: (seat.holder?.type === 'agent' ? 'bot' : 'user') as 'bot' | 'user',
                  iconClassName: seat.holder?.type === 'agent' ? 'text-primary' : 'text-muted-foreground',
                })),
            ]}
          />
          <DateInput
            value={dueOn}
            onChange={setDueOn}
            aria-label={t('board.quickAddDue')}
            className="text-xs"
          />
          <div className="grid grid-cols-2 gap-1.5">
            <InlinePopoverSelect<ProjectTaskPriority>
              ariaLabel={t('softwareMeta.priorityLabel')}
              value={priority}
              onValueChange={setPriority}
              triggerTestId="quick-add-priority-picker"
              popoverTestId="quick-add-priority-popover"
              optionTestIdPrefix="quick-add-priority-option-"
              triggerClassName="w-full"
              popoverClassName="w-44"
              options={PROJECT_TASK_PRIORITIES.map((p) => ({
                value: p,
                label: t(`softwareMeta.priorities.${p}`),
                ...(p !== 'none' ? { iconName: PRIORITY_ICON_NAME[p] } : {}),
              }))}
            />
            <InlinePopoverSelect<ProjectTaskIssueType>
              ariaLabel={t('softwareMeta.issueTypeLabel')}
              value={issueType}
              onValueChange={setIssueType}
              triggerTestId="quick-add-issue-type-picker"
              popoverTestId="quick-add-issue-type-popover"
              optionTestIdPrefix="quick-add-issue-type-option-"
              triggerClassName="w-full"
              popoverClassName="w-44"
              options={PROJECT_TASK_ISSUE_TYPES.map((kind) => ({
                value: kind,
                label: t(`softwareMeta.issueTypes.${kind}`),
                ...(kind !== 'task' ? { iconName: ISSUE_TYPE_ICON_NAME[kind] } : {}),
              }))}
            />
          </div>
          {milestones.length > 0 && (
            <InlinePopoverSelect
              ariaLabel={t('softwareMeta.milestonesLabel')}
              value={milestoneId}
              onValueChange={setMilestoneId}
              triggerTestId="quick-add-milestone-picker"
              popoverTestId="quick-add-milestone-popover"
              optionTestIdPrefix="quick-add-milestone-option-"
              triggerClassName="w-full"
              popoverClassName="w-56"
              options={[
                { value: '', label: t('softwareMeta.milestoneOptionNone') },
                ...milestones.map((ms) => ({
                  value: ms.id,
                  label: ms.name,
                  iconName: 'target' as const,
                })),
              ]}
            />
          )}
          {labels.length > 0 && (
            <ProjectTaskLabelsSelector
              compact
              labels={labels}
              selectedIds={labelIds}
              onChange={setLabelIds}
            />
          )}
          <TaskChecklistEditor
            key={resetCount}
            idPrefix={columnId ? `quick-add-${columnId}` : `quick-add-${status}`}
            label={t('modals.taskChecklistLabel')}
            value={checklist}
            stepError={stepError}
            onChange={(next) => {
              setChecklist(next);
              if (stepError && !hasBlankChecklistStep(next)) setStepError(false);
            }}
          />
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <button
          type="button"
          aria-expanded={showMore}
          onClick={() => setShowMore((v) => !v)}
          className="inline-flex min-h-8 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <ProjectIcon name="filters" className="size-3.5" />
          <span>{showMore ? t('board.quickAddHideOptions') : t('board.quickAddDue')}</span>
        </button>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="sm" variant="ghost" onClick={reset}>
            {t('board.quickAddCancel')}
          </Button>
          <Button type="submit" size="sm" loading={busy} disabled={!title.trim()}>
            {t('board.quickAddSubmit')}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function parseStoryPointsDraft(
  draft: string,
  badInput: boolean,
): { valid: true; value: number | null } | { valid: false } {
  if (badInput) return { valid: false };
  const trimmed = draft.trim();
  if (trimmed === '') return { valid: true, value: null };
  const parsed = Number(trimmed);
  if (
    Number.isInteger(parsed) &&
    parsed >= PROJECT_TASK_STORY_POINTS_MIN &&
    parsed <= PROJECT_TASK_STORY_POINTS_MAX
  ) {
    return { valid: true, value: parsed };
  }
  return { valid: false };
}

function StoryPointsChip({
  task,
  pointsEnabled,
  canEdit,
  onSetTaskPoints,
}: {
  task: ProjectTaskCard;
  pointsEnabled: boolean;
  canEdit: boolean;
  onSetTaskPoints?: ((taskId: string, storyPoints: number | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = pointsEnabled && canEdit && !task.checkedOut && !pendingCreate && onSetTaskPoints !== undefined;
  const hasPoints = task.storyPoints !== null && task.storyPoints !== undefined;
  const label = hasPoints ? t('cycles.pointsChip', { points: task.storyPoints! }) : t('cycles.setPointsShort');

  useEffect(() => {
    if (!editable) {
      restoreFocusRef.current = false;
      setEditing(false);
      setDraft('');
      setInvalid(false);
    }
  }, [editable]);

  useEffect(() => {
    if (!editing && editable && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [editing, editable]);

  if (!pointsEnabled) return null;

  if (!editable) {
    if (!hasPoints) return null;
    return (
      <Badge variant="outline" className="h-5 px-1.5 text-xs tabular-nums" data-testid="task-points-badge">
        {label}
      </Badge>
    );
  }

  if (!editing) {
    return (
      <button
        ref={triggerRef}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setDraft(hasPoints ? String(task.storyPoints) : '');
          setInvalid(false);
          setEditing(true);
        }}
        aria-label={`${t('cycles.pointsInputLabel')}: ${label}`}
        data-testid="task-points-trigger"
        className="inline-flex min-h-11 items-center rounded-md border border-border bg-muted/40 px-2 text-xs font-medium text-foreground tabular-nums hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
      >
        {label}
      </button>
    );
  }

  const commit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const badInput = Boolean(e.currentTarget.querySelector('input')?.validity.badInput);
    const parsed = parseStoryPointsDraft(draft, badInput);
    if (!parsed.valid) {
      setInvalid(true);
      return;
    }
    restoreFocusRef.current = true;
    setInvalid(false);
    onSetTaskPoints(task.id, parsed.value);
    setEditing(false);
  };

  return (
    <form
      noValidate
      onSubmit={commit}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e: KeyboardEvent<HTMLFormElement>) => {
        if (isImeComposingEvent(e)) return;
        if (e.key === 'Escape') {
          e.stopPropagation();
          restoreFocusRef.current = true;
          setInvalid(false);
          setEditing(false);
        }
      }}
      className="inline-flex flex-wrap items-center gap-1"
      data-testid="task-points-editor"
    >
      <Input
        type="number"
        min={PROJECT_TASK_STORY_POINTS_MIN}
        max={PROJECT_TASK_STORY_POINTS_MAX}
        step={1}
        inputMode="numeric"
        autoFocus
        aria-label={t('cycles.pointsInputLabel')}
        aria-invalid={invalid || undefined}
        placeholder={t('cycles.pointsPlaceholder')}
        value={draft}
        onChange={(e) => {
          setDraft(e.target.value);
          if (invalid) setInvalid(false);
        }}
        className="h-11 w-16 px-2 text-xs md:h-7"
      />
      <Button type="submit" size="sm" variant="outline" className="min-h-11 px-2 text-xs md:min-h-7">
        {t('cycles.pointsSave')}
      </Button>
      {invalid && (
        <span role="alert" className="text-xs text-destructive">
          {t('cycles.pointsPlaceholder')}
        </span>
      )}
    </form>
  );
}

function TaskSoftwareMetaBadges({
  task,
  projectId,
  milestones = [],
  canEdit = false,
  parentTitle,
  displayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS,
  hideEmptyMetaUntilHover = false,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  canEdit?: boolean | undefined;
  parentTitle?: string | undefined;
  displayPrefs?: ProjectDisplayPrefs | undefined;
  hideEmptyMetaUntilHover?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const priority = task.priority ?? 'none';
  const issueType = task.issueType ?? 'task';
  const labels = task.labels ?? [];
  const visibleLabels = displayPrefs.properties.labels ? labels.slice(0, 3) : [];
  const overflowCount = displayPrefs.properties.labels ? Math.max(0, labels.length - 3) : 0;
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editableMeta = canEdit && !task.checkedOut && !pendingCreate && projectId !== undefined;
  const hasSelectableMilestones = milestones.some((m) => m.status !== 'archived' || m.id === task.milestoneId);
  const showMilestone =
    displayPrefs.properties.milestone && (Boolean(task.milestoneName) || (editableMeta && hasSelectableMilestones));
  const showPriority = displayPrefs.properties.priority && (priority !== 'none' || editableMeta);
  const showIssueType = displayPrefs.properties.issueType && issueType !== 'task';
  const showSubIssuesMeta = displayPrefs.showSubIssues && displayPrefs.properties.subIssues;
  const subIssueCount = showSubIssuesMeta ? (task.subIssueCount ?? 0) : 0;
  const subIssueDoneCount = task.subIssueDoneCount ?? 0;
  const attachmentCount = task.attachmentCount ?? 0;
  const hasParent = showSubIssuesMeta && Boolean(task.parentTaskId);

  if (
    !showPriority &&
    !showIssueType &&
    !showMilestone &&
    visibleLabels.length === 0 &&
    subIssueCount === 0 &&
    attachmentCount === 0 &&
    !hasParent
  ) {
    return null;
  }

  return (
    <>
      {hasParent && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge
                variant="outline"
                className="h-5 max-w-44 gap-1 px-1.5 text-xs"
                data-testid="task-parent-ref-badge"
              />
            }
          >
            <ProjectIcon name="cornerDownRight" className="size-3 shrink-0" />
            <span className="truncate">
              {parentTitle
                ? t('softwareMeta.subIssues.parentRefChip', { title: parentTitle })
                : t('softwareMeta.subIssues.parentBannerLabel')}
            </span>
          </TooltipTrigger>
          <TooltipContent>{parentTitle ?? t('softwareMeta.subIssues.parentBannerLabel')}</TooltipContent>
        </Tooltip>
      )}
      {showPriority && (
        <InlinePriorityEditor
          task={task}
          projectId={projectId}
          canEdit={canEdit}
          hideWhenUnsetUntilHover={hideEmptyMetaUntilHover}
        />
      )}
      {showIssueType && (
        <Badge
          variant={ISSUE_TYPE_BADGE_VARIANT[issueType]}
          className="h-5 gap-1 px-1.5 text-xs"
          aria-label={`${t('softwareMeta.issueTypeLabel')}: ${t(`softwareMeta.issueTypes.${issueType}`)}`}
          data-testid="task-issue-type-badge"
        >
          <ProjectIcon name={ISSUE_TYPE_ICON_NAME[issueType]} className="size-3" />
          <span>{t(`softwareMeta.issueTypes.${issueType}`)}</span>
        </Badge>
      )}
      {showMilestone && (
        <InlineMilestoneEditor
          task={task}
          projectId={projectId}
          milestones={milestones}
          canEdit={canEdit}
          hideWhenUnsetUntilHover={hideEmptyMetaUntilHover}
        />
      )}
      {visibleLabels.map((lbl) => (
        <span
          key={lbl.id}
          data-testid="task-label-chip"
          className={`inline-flex h-5 max-w-32 items-center gap-1 rounded-full border px-2 text-xs font-medium ${PROJECT_LABEL_TONE[lbl.colorToken]}`}
        >
          <span className={`size-1.5 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[lbl.colorToken]}`} aria-hidden="true" />
          <span className="truncate">{lbl.name}</span>
        </span>
      ))}
      {overflowCount > 0 && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge
                variant="outline"
                className="h-5 px-1.5 text-xs tabular-nums"
                data-testid="task-label-overflow-badge"
              />
            }
          >
            {t('softwareMeta.labelsOverflow', { count: String(overflowCount) })}
          </TooltipTrigger>
          <TooltipContent>
            {labels
              .slice(3)
              .map((l) => l.name)
              .join(', ')}
          </TooltipContent>
        </Tooltip>
      )}
      {subIssueCount > 0 && (() => {
        const clampedDone = Math.max(0, Math.min(subIssueDoneCount, subIssueCount));
        const subIssuePct = Math.round((clampedDone / subIssueCount) * 100);
        return (
          <span className="inline-flex items-center gap-1.5" data-testid="task-sub-issues-group">
            <Badge
              variant="outline"
              className="h-5 gap-1 px-1.5 text-xs tabular-nums"
              data-testid="task-sub-issues-badge"
            >
              <ProjectIcon name="folderTree" className="size-3" />
              <span>
                {t('softwareMeta.subIssues.cardBadge', {
                  done: String(subIssueDoneCount),
                  total: String(subIssueCount),
                })}
              </span>
            </Badge>
            <span
              role="progressbar"
              aria-label={t('softwareMeta.subIssues.progressBarAria', {
                done: String(clampedDone),
                total: String(subIssueCount),
                pct: String(subIssuePct),
              })}
              aria-valuemin={0}
              aria-valuemax={subIssueCount}
              aria-valuenow={clampedDone}
              data-testid="task-sub-issues-progress"
              className="inline-flex h-1.5 w-12 shrink-0 overflow-hidden rounded-full bg-muted"
            >
              <span
                className={
                  clampedDone >= subIssueCount
                    ? 'h-full rounded-full bg-success transition-all'
                    : 'h-full rounded-full bg-primary transition-all'
                }
                style={{ width: `${subIssuePct}%` }}
              />
            </span>
          </span>
        );
      })()}
      {attachmentCount > 0 && (
        <Badge
          variant="outline"
          className="h-5 gap-1 px-1.5 text-xs tabular-nums"
          data-testid="task-attachments-badge"
        >
          <ProjectIcon name="paperclip" className="size-3" />
          <span>{t('softwareMeta.attachments.cardBadge', { count: String(attachmentCount) })}</span>
        </Badge>
      )}
    </>
  );
}

function TaskMetaBadges({
  task,
  projectId,
  seats,
  customColumns = [],
  milestones = [],
  customFields = [],
  displayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS,
  pointsEnabled = false,
  cyclesEnabled = false,
  githubEnabled = false,
  includeCancelled = true,
  cycleName,
  parentTitle,
  canEdit = false,
  hideEmptyMetaUntilHover = false,
  onMoveStatus,
  onMoveColumn,
  onSetTaskPoints,
}: {
  task: ProjectTaskCard;
  projectId?: string | undefined;
  seats: readonly ProjectSeat[];
  customColumns?: readonly ProjectColumn[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  displayPrefs?: ProjectDisplayPrefs | undefined;
  pointsEnabled?: boolean;
  cyclesEnabled?: boolean;
  githubEnabled?: boolean;
  includeCancelled?: boolean | undefined;
  cycleName?: string | undefined;
  parentTitle?: string | undefined;
  canEdit?: boolean;
  hideEmptyMetaUntilHover?: boolean | undefined;
  onMoveStatus?: ((taskId: string, nextStatus: TaskStatus) => void) | undefined;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
  onSetTaskPoints?: ((taskId: string, storyPoints: number | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const activeQueryClient = useQueryClient();
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const showInlineStatus =
    canEdit &&
    !task.checkedOut &&
    !pendingCreate &&
    (onMoveStatus !== undefined || (customColumns.length > 0 && onMoveColumn !== undefined));

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {showInlineStatus && (
        <InlineStatusEditor
          task={task}
          customColumns={customColumns}
          canEdit={canEdit}
          includeCancelled={includeCancelled}
          variant="card"
          onMoveStatus={onMoveStatus}
          onMoveColumn={onMoveColumn}
        />
      )}
      {displayPrefs.properties.assignee && (
        <InlineAssigneeEditor task={task} projectId={projectId} seats={seats} canEdit={canEdit} variant="card" />
      )}
      <TaskSoftwareMetaBadges
        task={task}
        projectId={projectId}
        milestones={milestones}
        canEdit={canEdit}
        parentTitle={parentTitle}
        displayPrefs={displayPrefs}
        hideEmptyMetaUntilHover={hideEmptyMetaUntilHover}
      />
      {displayPrefs.properties.milestone && cyclesEnabled && cycleName && (
        <Badge variant="outline" className="h-5 px-1.5 text-xs" data-testid="task-cycle-badge">
          {cycleName}
        </Badge>
      )}
      <StoryPointsChip
        task={task}
        pointsEnabled={pointsEnabled && displayPrefs.properties.estimates}
        canEdit={canEdit}
        onSetTaskPoints={onSetTaskPoints}
      />
      {displayPrefs.properties.dueDate && (
        <InlineDueDateEditor task={task} projectId={projectId} canEdit={canEdit} variant="card" />
      )}
      {task.recurrence && (
        <Badge variant="outline" className="h-5 gap-1 px-1.5 text-xs" data-testid="task-recurrence-badge">
          <ProjectIcon name="repeat" className="size-3" />
          <span>{formatRecurrenceBadgeLabel(task.recurrence, t)}</span>
        </Badge>
      )}
      {task.tainted && (
        <Tooltip>
          <TooltipTrigger render={<Badge variant="warning" className="h-5 px-1.5 text-xs" />}>
            {t('task.tainted')}
          </TooltipTrigger>
          <TooltipContent>{t('task.taintedHint')}</TooltipContent>
        </Tooltip>
      )}
      {task.checkedOut && (
        <Tooltip>
          <TooltipTrigger render={<Badge variant="brand" className="h-5 gap-1 px-1.5 text-xs" />}>
            <ProjectIcon name="bot" className="size-3" />
            <span>{t('task.checkedOut')}</span>
          </TooltipTrigger>
          <TooltipContent>{t('task.checkedOutLocked')}</TooltipContent>
        </Tooltip>
      )}
      {displayPrefs.showSubIssues && displayPrefs.properties.subIssues && (
        <TaskChecklistBadge steps={task.checklist ?? []} />
      )}
      {displayPrefs.properties.customFields && (
        <ProjectCustomFieldCardPills
          values={task.customFields ?? []}
          customFields={customFields}
          formatDate={(iso) => f.date(iso)}
        />
      )}
      {displayPrefs.properties.dependencies && (task.openBlockerCount ?? 0) > 0 && (
        <Badge variant="warning" className="h-5 gap-1 px-1.5 text-xs tabular-nums" data-testid="task-blocked-by-badge">
          <ProjectIcon name="link" className="size-3" />
          <span>{t('dependencies.cardBlockedByBadge', { count: task.openBlockerCount ?? 0 })}</span>
        </Badge>
      )}
      {displayPrefs.properties.dependencies && (task.blockingCount ?? 0) > 0 && (
        <Badge variant="outline" className="h-5 gap-1 px-1.5 text-xs tabular-nums" data-testid="task-blocking-badge">
          <ProjectIcon name="arrowUp" className="size-3" />
          <span>{t('dependencies.cardBlockingBadge', { count: task.blockingCount ?? 0 })}</span>
        </Badge>
      )}
      {task.commentCount > 0 && (
        <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
          <NavIcon name="comments" className="size-3" />
          <span>{task.commentCount}</span>
        </span>
      )}
      {githubEnabled && displayPrefs.properties.github && (task.githubLinkCount ?? 0) > 0 && (
        <Badge
          variant="outline"
          className="h-5 gap-1 px-1.5 text-xs tabular-nums"
          data-testid="task-github-link-count"
        >
          <ProjectIcon name="link" className="size-3" />
          <span>
            {task.githubProvider
              ? t('github.cardLinksProviderBadge', {
                  provider: gitProviderDisplayName(task.githubProvider),
                  count: task.githubLinkCount ?? 0,
                })
              : t('github.cardLinksBadge', { count: task.githubLinkCount ?? 0 })}
          </span>
        </Badge>
      )}
      {githubEnabled && displayPrefs.properties.github && task.githubBranchName && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Badge
                variant="secondary"
                className="h-5 max-w-32 gap-1 px-1.5 font-mono text-xs"
                data-testid="task-git-branch-badge"
              />
            }
          >
            <ProjectIcon name="gitBranch" className="size-3 shrink-0" />
            <span className="truncate">{task.githubBranchName}</span>
          </TooltipTrigger>
          <TooltipContent>{task.githubBranchName}</TooltipContent>
        </Tooltip>
      )}
      {githubEnabled && displayPrefs.properties.github && shortCommitSha(task.githubLatestCommitSha) && (
        (() => {
          const sha = shortCommitSha(task.githubLatestCommitSha) ?? '';
          const commitLabel = task.githubLatestCommitMessage ? `${sha} ${task.githubLatestCommitMessage}` : sha;
          return (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Badge
                    variant="outline"
                    className="h-5 px-1.5 font-mono text-xs"
                    data-testid="task-git-commit-badge"
                  />
                }
              >
                {sha}
              </TooltipTrigger>
              <TooltipContent>{commitLabel}</TooltipContent>
            </Tooltip>
          );
        })()
      )}
      {githubEnabled && displayPrefs.properties.github && task.githubReviewState && (
        <Badge
          variant={githubReviewBadgeVariant(task.githubReviewState)}
          className="h-5 px-1.5 text-xs"
          data-testid="task-github-review-badge"
        >
          {t(`github.${reviewStateMessageKey(task.githubReviewState)}`)}
        </Badge>
      )}
      {githubEnabled && displayPrefs.properties.github && task.githubCiState && (
        (() => {
          const safeDetails = task.githubCiDetailsUrl ? safeGitItemUrl(task.githubCiDetailsUrl) : null;
          const label = t(`github.${ciStateMessageKey(task.githubCiState)}`);
          return safeDetails ? (
            <a
              href={safeDetails}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="inline-flex min-h-11 items-center rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
              data-testid="task-github-ci-badge"
            >
              <Badge variant={githubCiBadgeVariant(task.githubCiState)} className="h-5 px-1.5 text-xs">
                {label}
              </Badge>
            </a>
          ) : (
            <Badge
              variant={githubCiBadgeVariant(task.githubCiState)}
              className="h-5 px-1.5 text-xs"
              data-testid="task-github-ci-badge"
            >
              {label}
            </Badge>
          );
        })()
      )}
    </div>
  );
}

function focusSiblingAfterBoundaryMove(button: HTMLButtonElement, direction: 'up' | 'down'): void {
  const sibling = direction === 'up' ? button.nextElementSibling : button.previousElementSibling;
  if (sibling instanceof HTMLButtonElement) {
    requestAnimationFrame(() => sibling.focus());
  }
}

function dropPlaceForCard(
  e: DragEvent<HTMLElement>,
  sameColumn: boolean,
  draggingIndex: number,
  targetIndex: number,
): 'before' | 'after' {
  const rect = e.currentTarget.getBoundingClientRect();
  const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
  if (ratio < 0.35) return 'before';
  if (ratio > 0.65) return 'after';
  if (sameColumn && draggingIndex >= 0 && targetIndex >= 0) {
    return draggingIndex > targetIndex ? 'before' : 'after';
  }
  return ratio < 0.5 ? 'before' : 'after';
}

function TaskCardOverflowMenu({
  task,
  customColumns,
  resolvedColumnId,
  triggerTestId,
  contentTestId,
  includeVyItem = false,
  pendingCreate = false,
  open,
  onOpenChange,
  onMoveStatus,
  onMoveColumn,
  onEdit,
  onQuickVy,
  onRemove,
}: {
  task: ProjectTaskCard;
  customColumns: readonly ProjectColumn[];
  resolvedColumnId: string | null;
  triggerTestId: string;
  contentTestId: string;
  includeVyItem?: boolean | undefined;
  pendingCreate?: boolean | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onMoveStatus: (taskId: string, nextStatus: TaskStatus) => void;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
  onEdit: (task: ProjectTaskCard) => void;
  onQuickVy?: ((task: ProjectTaskCard) => void) | undefined;
  onRemove: (task: ProjectTaskCard) => void;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const moveLocked = task.checkedOut || pendingCreate;
  const hasCustomCols = customColumns.length > 0 && onMoveColumn !== undefined;
  const currentMoveValue = hasCustomCols
    ? task.status === 'cancelled'
      ? '__cancelled__'
      : (resolvedColumnId ?? `__unmapped__:${task.status}`)
    : task.status;

  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger
        data-testid={triggerTestId}
        aria-label={t('task.cardMenuAria', { title: taskTitleText(task) })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7"
          />
        }
      >
        <svg viewBox="0 0 16 16" className="size-3.5" fill="currentColor" aria-hidden="true">
          <circle cx="3.5" cy="8" r="1.25" />
          <circle cx="8" cy="8" r="1.25" />
          <circle cx="12.5" cy="8" r="1.25" />
        </svg>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-52"
        data-testid={contentTestId}
        onClick={(e) => e.stopPropagation()}
      >
        <DropdownMenuItem
          disabled={pendingCreate}
          onClick={() => {
            if (!pendingCreate) onEdit(task);
          }}
          data-testid="task-menu-edit-item"
          aria-label={t('task.editTaskOf', { title: taskTitleText(task) })}
          className="max-md:min-h-11"
        >
          <ProjectIcon name="edit" className="size-3.5" />
          <span>{t('task.editAction')}</span>
        </DropdownMenuItem>
        {includeVyItem && onQuickVy && (
          <DropdownMenuItem
            disabled={pendingCreate}
            onClick={() => {
              if (!pendingCreate) onQuickVy(task);
            }}
            data-testid="task-quick-vy-button"
            aria-label={t('workToolbar.quickVyTaskAria', { title: taskTitleText(task) })}
            className="max-md:min-h-11 text-primary"
          >
            <ProjectIcon name="sparkles" className="size-3.5" />
            <span>{t('workToolbar.vyLabel')}</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <p
          aria-hidden="true"
          className="px-2 py-1 text-xs font-medium text-muted-foreground"
          data-testid="card-move-column-heading"
        >
          {hasCustomCols ? t('task.moveToColumn') : t('task.moveToStatus')}
        </p>
        <DropdownMenuRadioGroup
          aria-label={hasCustomCols ? t('task.moveToColumn') : t('task.moveToStatus')}
          value={currentMoveValue}
          onValueChange={(nextVal) => {
            if (moveLocked) return;
            if (hasCustomCols && onMoveColumn) {
              if (nextVal === '__cancelled__') {
                onMoveStatus(task.id, 'cancelled');
                return;
              }
              const target = customColumns.find((col) => col.id === nextVal);
              if (target) onMoveColumn(task.id, target);
              return;
            }
            onMoveStatus(task.id, nextVal as TaskStatus);
          }}
        >
          {hasCustomCols
            ? (
              <>
                {customColumns.map((col) => (
                  <DropdownMenuRadioItem
                    key={col.id}
                    value={col.id}
                    disabled={moveLocked}
                    data-testid={`card-move-column-option-${col.id}`}
                    className="max-md:min-h-11 text-xs"
                  >
                    <span className={`size-2 shrink-0 rounded-full ${COLUMN_COLOR_DOT_CLASS[col.color]}`} aria-hidden="true" />
                    <span className="truncate">{col.name}</span>
                  </DropdownMenuRadioItem>
                ))}
                <DropdownMenuRadioItem
                  value="__cancelled__"
                  disabled={moveLocked}
                  data-testid="card-move-column-option-cancelled"
                  className="max-md:min-h-11 text-xs"
                >
                  <span className={`size-2 shrink-0 rounded-full ${COLUMN_DOT_CLASS.cancelled}`} aria-hidden="true" />
                  <span className="truncate">{tt('status.cancelled')}</span>
                </DropdownMenuRadioItem>
              </>
            )
            : TASK_STATUSES.map((st) => (
                <DropdownMenuRadioItem
                  key={st}
                  value={st}
                  disabled={moveLocked}
                  data-testid={`card-move-status-option-${st}`}
                  className="max-md:min-h-11 text-xs"
                >
                  <span className={`size-2 shrink-0 rounded-full ${COLUMN_DOT_CLASS[st]}`} aria-hidden="true" />
                  <span className="truncate">{tt(`status.${st}`)}</span>
                </DropdownMenuRadioItem>
              ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={pendingCreate}
          onClick={() => {
            if (!pendingCreate) onRemove(task);
          }}
          data-testid="task-menu-remove-item"
          aria-label={t('task.removeFromProjectOf', { title: taskTitleText(task) })}
          className="max-md:min-h-11 text-destructive focus:text-destructive"
        >
          <ProjectIcon name="unlink" className="size-3.5" />
          <span>{t('task.removeAction')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ListRowStatusControl({
  task,
  customColumns,
  canEdit,
  includeCancelled = true,
  onMoveStatus,
  onMoveColumn,
}: {
  task: ProjectTaskCard;
  customColumns: readonly ProjectColumn[];
  canEdit: boolean;
  includeCancelled?: boolean | undefined;
  onMoveStatus: (taskId: string, nextStatus: TaskStatus) => void;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
}) {
  return (
    <InlineStatusEditor
      task={task}
      customColumns={customColumns}
      canEdit={canEdit}
      includeCancelled={includeCancelled}
      variant="dot"
      onMoveStatus={onMoveStatus}
      onMoveColumn={onMoveColumn}
    />
  );
}

function ListRowTitleCell({
  slug,
  projectId,
  task,
  canEdit,
  pendingCreate,
  onTitleSaved,
}: {
  slug: string;
  projectId?: string | undefined;
  task: ProjectTaskCard;
  canEdit: boolean;
  pendingCreate: boolean;
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const [editing, setEditing] = useState(false);
  const renameBtnRef = useRef<HTMLButtonElement>(null);
  const editable = canEdit && !task.checkedOut && !pendingCreate;

  useEffect(() => {
    if (!editable && editing) {
      setEditing(false);
    }
  }, [editable, editing]);

  return (
    <>
      <InlineTitleEditor
        slug={slug}
        projectId={projectId}
        task={task}
        canEdit={canEdit}
        variant="list"
        pendingCreate={pendingCreate}
        editing={editing}
        onEditingChange={setEditing}
        returnFocusRef={renameBtnRef}
        onTitleSaved={onTitleSaved}
        linkClassName="inline-flex min-h-11 min-w-0 items-center rounded text-sm font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
      />
      {editable && !editing && (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                ref={renameBtnRef}
                type="button"
                data-testid="task-inline-rename-btn"
                aria-label={t('inlineMeta.renameTitleAria', { title: taskTitleText(task) })}
                onClick={(e) => {
                  e.stopPropagation();
                  setEditing(true);
                }}
                className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
              />
            }
          >
            <InlineRenameIcon className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>{t('inlineMeta.renameTitle')}</TooltipContent>
        </Tooltip>
      )}
    </>
  );
}

function TaskBoardCard({
  slug,
  projectId,
  task,
  seats,
  milestones = [],
  customColumns,
  customFields = [],
  displayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS,
  canEdit,
  includeCancelled = true,
  pointsEnabled,
  cyclesEnabled,
  githubEnabled,
  cycleName,
  parentTitle,
  dragging,
  dropEdge,
  selected = false,
  kbdActive = false,
  onToggleSelect,
  canMoveUp,
  canMoveDown,
  isSecondInColumn,
  isSecondToLastInColumn,
  customSortActive,
  showReorder,
  onDragStart,
  onDragEnd,
  onDragOverCard,
  onDropOnCard,
  onMoveUp,
  onMoveDown,
  onMoveStatus,
  onMoveColumn,
  onSetTaskPoints,
  onTitleSaved,
  onQuickVy,
  onEdit,
  onRemove,
}: {
  slug: string;
  projectId?: string | undefined;
  task: ProjectTaskCard;
  seats: readonly ProjectSeat[];
  milestones?: readonly ProjectMilestone[] | undefined;
  customColumns: readonly ProjectColumn[];
  customFields?: readonly ProjectCustomField[] | undefined;
  displayPrefs?: ProjectDisplayPrefs | undefined;
  canEdit: boolean;
  includeCancelled?: boolean | undefined;
  pointsEnabled: boolean;
  cyclesEnabled: boolean;
  githubEnabled: boolean;
  cycleName?: string | undefined;
  parentTitle?: string | undefined;
  dragging: boolean;
  dropEdge: 'before' | 'after' | null;
  selected?: boolean | undefined;
  kbdActive?: boolean | undefined;
  onToggleSelect?: ((shiftKey: boolean) => void) | undefined;
  canMoveUp: boolean;
  canMoveDown: boolean;
  isSecondInColumn: boolean;
  isSecondToLastInColumn: boolean;
  customSortActive: boolean;
  showReorder: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverCard: (e: DragEvent<HTMLLIElement>) => void;
  onDropOnCard: (e: DragEvent<HTMLLIElement>) => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onMoveStatus: (taskId: string, nextStatus: TaskStatus) => void;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
  onSetTaskPoints?: ((taskId: string, storyPoints: number | null) => void) | undefined;
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
  onQuickVy?: ((task: ProjectTaskCard) => void) | undefined;
  onEdit: (task: ProjectTaskCard) => void;
  onRemove: (task: ProjectTaskCard) => void;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [copiedCardBranch, setCopiedCardBranch] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const renameBtnRef = useRef<HTMLButtonElement>(null);
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const canRenameInline = canEdit && !task.checkedOut && !pendingCreate;
  const draggable = canRenameInline && !editingTitle;

  useEffect(() => {
    if (!canRenameInline && editingTitle) {
      setEditingTitle(false);
    }
  }, [canRenameInline, editingTitle]);
  const isCompact = displayPrefs.density === 'compact';
  const resolvedColumnId = resolveBoardColumnId(customColumns, task);
  const cardBranchName =
    githubEnabled && displayPrefs.properties.github && task.taskKey
      ? buildProjectGitBranchName({
          issueType: task.issueType,
          taskKey: task.taskKey,
          taskId: task.id,
          title: task.title,
        })
      : null;
  const dropRing =
    dropEdge === 'before'
      ? 'border-t-2 border-t-primary ring-1 ring-primary/25'
      : dropEdge === 'after'
        ? 'border-b-2 border-b-primary ring-1 ring-primary/25'
        : '';
  const showUtilityLeft = Boolean(
    (canEdit && onToggleSelect) ||
      (displayPrefs.properties.id && githubEnabled && task.taskKey) ||
      cardBranchName,
  );
  const showUtilityStrip = canEdit || showUtilityLeft;

  return (
    <li
      data-testid="project-task-card"
      data-task-id={task.id}
      data-vt-task-id={task.id}
      data-task-status={task.status}
      data-column-id={resolvedColumnId ?? undefined}
      data-density={displayPrefs.density}
      data-pending-create={pendingCreate ? 'true' : undefined}
      aria-busy={pendingCreate ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-kbd-active={kbdActive ? 'true' : undefined}
      tabIndex={kbdActive ? 0 : -1}
      draggable={draggable}
      onDragStart={(e) => {
        if (!draggable) return;
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', task.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOverCard}
      onDrop={onDropOnCard}
      className={`vt-card group rounded-lg border border-border bg-card ${
        isCompact ? 'p-3 md:p-2' : 'p-3'
      } transition-[transform,opacity,border-color,box-shadow] duration-150 hover:border-foreground/25 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
        draggable ? 'cursor-grab active:cursor-grabbing' : ''
      } ${dragging ? 'opacity-60 shadow-sm border-primary/60 motion-safe:rotate-1 motion-safe:scale-[1.01]' : pendingCreate ? 'opacity-85' : ''} ${
        selected ? 'border-primary/60 bg-primary/5 ring-1 ring-primary' : ''
      } ${
        kbdActive ? 'ring-2 ring-primary ring-offset-1 ring-offset-background' : ''
      } ${dropRing}`}
    >
      {showUtilityStrip && (
        <div
          data-testid="task-card-utility-row"
          className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1"
        >
          {showUtilityLeft && (
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {canEdit && onToggleSelect && (
                <button
                  type="button"
                  role="checkbox"
                  disabled={pendingCreate}
                  aria-checked={selected}
                  aria-label={t('softwareMeta.bulk.selectTaskAria', { title: taskTitleText(task) })}
                  data-testid="task-bulk-select"
                  data-task-id={task.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (pendingCreate) return;
                    onToggleSelect(e.shiftKey);
                  }}
                  className={`grid size-11 shrink-0 place-items-center rounded text-muted-foreground transition-opacity hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-6 ${
                    selected || menuOpen
                      ? 'opacity-100'
                      : 'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`grid size-4 place-items-center rounded-[4px] border transition-colors ${
                      selected ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background'
                    }`}
                  >
                    {selected && <span className="text-xs leading-none font-bold">✓</span>}
                  </span>
                </button>
              )}
              {displayPrefs.properties.id && githubEnabled && task.taskKey && (
                <Badge
                  variant="outline"
                  className="h-5 shrink-0 px-1.5 font-mono text-xs"
                  data-testid="task-github-key"
                >
                  {task.taskKey}
                </Badge>
              )}
              {cardBranchName && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (!navigator.clipboard?.writeText) return;
                          void navigator.clipboard
                            .writeText(cardBranchName)
                            .then(() => {
                              setCopiedCardBranch(true);
                              setTimeout(() => setCopiedCardBranch(false), 2000);
                            })
                            .catch(() => {});
                        }}
                        aria-label={`${t('github.copyBranchBtn')}: ${cardBranchName}`}
                        data-testid="card-copy-branch-btn"
                        className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6"
                      />
                    }
                  >
                    <ProjectIcon name={copiedCardBranch ? 'check' : 'gitBranch'} className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipContent>{copiedCardBranch ? t('github.copyBranchCopied') : cardBranchName}</TooltipContent>
                </Tooltip>
              )}
            </div>
          )}
          {canEdit && (
            <div
              className={`ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-0.5 transition-opacity ${
                menuOpen
                  ? 'opacity-100'
                  : 'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-within:opacity-100'
              }`}
            >
              {showReorder && (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          disabled={!canMoveUp || pendingCreate}
                          onClick={(e) => {
                            if (pendingCreate) return;
                            if (isSecondInColumn) focusSiblingAfterBoundaryMove(e.currentTarget, 'up');
                            onMoveUp();
                          }}
                          aria-label={t('task.moveUpOf', { title: taskTitleText(task) })}
                          data-testid="move-task-up"
                          className="grid size-11 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-7"
                        />
                      }
                    >
                      <ProjectIcon name="arrowUp" className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent>{customSortActive ? t('task.reorderDisabledBySort') : t('task.moveUp')}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          disabled={!canMoveDown || pendingCreate}
                          onClick={(e) => {
                            if (pendingCreate) return;
                            if (isSecondToLastInColumn) focusSiblingAfterBoundaryMove(e.currentTarget, 'down');
                            onMoveDown();
                          }}
                          aria-label={t('task.moveDownOf', { title: taskTitleText(task) })}
                          data-testid="move-task-down"
                          className="grid size-11 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-7"
                        />
                      }
                    >
                      <ProjectIcon name="arrowDown" className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent>{customSortActive ? t('task.reorderDisabledBySort') : t('task.moveDown')}</TooltipContent>
                  </Tooltip>
                </>
              )}
              {onQuickVy && (
                <button
                  type="button"
                  disabled={pendingCreate}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!pendingCreate) onQuickVy(task);
                  }}
                  aria-label={t('workToolbar.quickVyTaskAria', { title: taskTitleText(task) })}
                  data-testid="task-quick-vy-button"
                  className="grid size-11 place-items-center rounded text-primary hover:bg-primary/10 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-7"
                >
                  <ProjectIcon name="sparkles" className="size-3.5" />
                </button>
              )}
              {canRenameInline && (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        ref={renameBtnRef}
                        type="button"
                        data-testid="task-inline-rename-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          setEditingTitle(true);
                        }}
                        aria-label={t('inlineMeta.renameTitleAria', { title: taskTitleText(task) })}
                        className="grid size-11 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7"
                      />
                    }
                  >
                    <InlineRenameIcon className="size-3.5" />
                  </TooltipTrigger>
                  <TooltipContent>{t('inlineMeta.renameTitle')}</TooltipContent>
                </Tooltip>
              )}
              <button
                type="button"
                disabled={pendingCreate}
                onClick={() => {
                  if (!pendingCreate) onEdit(task);
                }}
                aria-label={t('task.editTaskOf', { title: taskTitleText(task) })}
                className="grid size-11 place-items-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-7"
              >
                <ProjectIcon name="edit" className="size-3.5" />
              </button>
              <TaskCardOverflowMenu
                task={task}
                customColumns={customColumns}
                resolvedColumnId={resolvedColumnId}
                triggerTestId="task-card-menu-trigger"
                contentTestId="task-card-menu-content"
                pendingCreate={pendingCreate}
                open={menuOpen}
                onOpenChange={setMenuOpen}
                onMoveStatus={onMoveStatus}
                onMoveColumn={onMoveColumn}
                onEdit={onEdit}
                onRemove={onRemove}
              />
            </div>
          )}
        </div>
      )}

      <InlineTitleEditor
        slug={slug}
        projectId={projectId}
        task={task}
        canEdit={canEdit}
        variant="card"
        pendingCreate={pendingCreate}
        editing={editingTitle}
        onEditingChange={setEditingTitle}
        returnFocusRef={renameBtnRef}
        onTitleSaved={onTitleSaved}
        linkClassName={`${showUtilityStrip ? (isCompact ? 'mt-1 ' : 'mt-1.5 ') : ''}block w-full break-words rounded text-sm leading-snug font-medium ${pendingCreate ? 'text-foreground/80' : 'text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'}`}
      />

      <div className={isCompact ? 'mt-2.5 md:mt-1.5' : 'mt-2.5'}>
        <TaskMetaBadges
          task={task}
          projectId={projectId}
          seats={seats}
          customColumns={customColumns}
          milestones={milestones}
          customFields={customFields}
          displayPrefs={displayPrefs}
          pointsEnabled={pointsEnabled}
          cyclesEnabled={cyclesEnabled}
          githubEnabled={githubEnabled}
          includeCancelled={includeCancelled}
          cycleName={cycleName}
          parentTitle={parentTitle}
          canEdit={canEdit}
          hideEmptyMetaUntilHover
          onMoveStatus={onMoveStatus}
          onMoveColumn={onMoveColumn}
          onSetTaskPoints={onSetTaskPoints}
        />
      </div>
    </li>
  );
}

function bucketKeyOfTask(task: ProjectTaskCard, customColumns: readonly ProjectColumn[]): string {
  if (customColumns.length === 0 || task.status === 'cancelled') return task.status;
  return resolveBoardColumnId(customColumns, task) ?? task.status;
}

export type SubIssueListMode = 'grouped' | 'all' | 'hide';

export function arrangeListTasksByHierarchy(
  listTasks: readonly ProjectTaskCard[],
  mode: SubIssueListMode,
): { task: ProjectTaskCard; isChildRow: boolean }[] {
  if (mode === 'hide') {
    return listTasks.filter((item) => !item.parentTaskId).map((task) => ({ task, isChildRow: false }));
  }
  if (mode === 'all') {
    return listTasks.map((task) => ({ task, isChildRow: Boolean(task.parentTaskId) }));
  }
  const visibleIds = new Set(listTasks.map((item) => item.id));
  const childrenByParentId = new Map<string, ProjectTaskCard[]>();
  const topOrOrphans: { task: ProjectTaskCard; isChildRow: boolean }[] = [];
  for (const item of listTasks) {
    if (item.parentTaskId && visibleIds.has(item.parentTaskId)) {
      const bucket = childrenByParentId.get(item.parentTaskId);
      if (bucket) bucket.push(item);
      else childrenByParentId.set(item.parentTaskId, [item]);
    } else {
      topOrOrphans.push({ task: item, isChildRow: Boolean(item.parentTaskId) });
    }
  }
  const result: { task: ProjectTaskCard; isChildRow: boolean }[] = [];
  for (const entry of topOrOrphans) {
    result.push(entry);
    const children = childrenByParentId.get(entry.task.id);
    if (children) {
      for (const child of children) {
        result.push({ task: child, isChildRow: true });
      }
    }
  }
  return result;
}

export interface ListRowReorderPeers {
  prev: ProjectTaskCard | undefined;
  next: ProjectTaskCard | undefined;
  isSecondInGroup: boolean;
  isSecondToLastInGroup: boolean;
}

/** Computes same-level prev/next reorder anchors and boundary flags for rendered list rows. */
export function computeListReorderPeers(
  rows: readonly { task: ProjectTaskCard; isChildRow: boolean }[],
  mode: SubIssueListMode,
): ListRowReorderPeers[] {
  if (mode !== 'grouped') {
    return rows.map((_, idx) => ({
      prev: idx > 0 ? rows[idx - 1]?.task : undefined,
      next: idx < rows.length - 1 ? rows[idx + 1]?.task : undefined,
      isSecondInGroup: idx === 1,
      isSecondToLastInGroup: idx === rows.length - 2,
    }));
  }

  const visibleIds = new Set(rows.map((row) => row.task.id));
  const groupedIndices = new Map<string | null, number[]>();

  for (let idx = 0; idx < rows.length; idx += 1) {
    const task = rows[idx]?.task;
    if (!task) continue;
    const groupKey =
      task.parentTaskId && task.parentTaskId !== task.id && visibleIds.has(task.parentTaskId)
        ? task.parentTaskId
        : null;
    const bucket = groupedIndices.get(groupKey);
    if (bucket) bucket.push(idx);
    else groupedIndices.set(groupKey, [idx]);
  }

  const peers: ListRowReorderPeers[] = rows.map(() => ({
    prev: undefined,
    next: undefined,
    isSecondInGroup: false,
    isSecondToLastInGroup: false,
  }));

  for (const indices of groupedIndices.values()) {
    for (let pos = 0; pos < indices.length; pos += 1) {
      const rowIdx = indices[pos];
      if (rowIdx === undefined) continue;
      const prevIdx = pos > 0 ? indices[pos - 1] : undefined;
      const nextIdx = pos < indices.length - 1 ? indices[pos + 1] : undefined;
      peers[rowIdx] = {
        prev: prevIdx !== undefined ? rows[prevIdx]?.task : undefined,
        next: nextIdx !== undefined ? rows[nextIdx]?.task : undefined,
        isSecondInGroup: pos === 1,
        isSecondToLastInGroup: pos === indices.length - 2,
      };
    }
  }

  return peers;
}

export function ProjectBoardView({
  slug,
  projectId,
  view,
  tasks,
  seats,
  columns: customColumnsProp,
  labels = [],
  milestones = [],
  issueTemplates = [],
  customFields = [],
  displayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS,
  onShowEmptyCols,
  defaultSubIssueListMode = 'grouped',
  canEdit,
  includeCancelled,
  creatingTask,
  customSortActive = false,
  cyclesEnabled = false,
  pointsEnabled = false,
  githubEnabled = false,
  cycleNamesById,
  selectedTaskIds = [],
  activeTaskId = null,
  visibleTaskIdsRef,
  columnMoveRequest = null,
  onColumnMoveHandled,
  onToggleTaskSelect,
  onSetTaskPoints,
  onTitleSaved,
  onMoveStatus,
  onMoveColumn,
  onReorderTask,
  onUpdateTaskGroupFields,
  onCreateTask,
  onQuickVyTask,
  onEditTask,
  onRemoveTask,
  isFiltered = false,
  onOpenAddTask,
  onOpenVyPropose,
  onOpenFromTemplate,
}: {
  slug: string;
  projectId?: string | undefined;
  view: ProjectViewMode;
  tasks: readonly ProjectTaskCard[];
  seats: readonly ProjectSeat[];
  columns?: readonly ProjectColumn[] | undefined;
  labels?: readonly ProjectLabel[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  issueTemplates?: readonly ProjectIssueTemplate[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  displayPrefs?: ProjectDisplayPrefs | undefined;
  onShowEmptyCols?: (() => void) | undefined;
  defaultSubIssueListMode?: SubIssueListMode | undefined;
  canEdit: boolean;
  includeCancelled: boolean;
  creatingTask: boolean;
  customSortActive?: boolean;
  cyclesEnabled?: boolean;
  pointsEnabled?: boolean;
  githubEnabled?: boolean;
  cycleNamesById?: ReadonlyMap<string, string>;
  selectedTaskIds?: readonly string[] | undefined;
  activeTaskId?: string | null | undefined;
  visibleTaskIdsRef?: MutableRefObject<readonly string[]> | undefined;
  columnMoveRequest?: { taskId: string; delta: -1 | 1; seq: number } | null | undefined;
  onColumnMoveHandled?: (() => void) | undefined;
  onToggleTaskSelect?: ((taskId: string, opts: { shiftKey: boolean; orderedIds: readonly string[] }) => void) | undefined;
  onSetTaskPoints?: ((taskId: string, storyPoints: number | null) => void) | undefined;
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
  onMoveStatus: (taskId: string, nextStatus: TaskStatus, placement?: TaskPlacement) => void;
  onMoveColumn?: ((taskId: string, column: ProjectColumn, placement?: TaskPlacement) => void) | undefined;
  onReorderTask?: (taskId: string, placement: TaskPlacement) => void;
  onUpdateTaskGroupFields?: ((taskId: string, patch: TaskGroupSeedPatch) => void) | undefined;
  onCreateTask: (
    input: {
      title: string;
      description?: string;
      assigneePositionId: string | null;
      due?: string;
      checklist?: TaskChecklistStep[];
      status: BoardColumnStatus;
      columnId?: string;
      priority?: ProjectTaskPriority;
      issueType?: ProjectTaskIssueType;
      milestoneId?: string | null;
      labelIds?: string[];
      templateId?: string;
    },
    done: () => void,
  ) => void;
  onQuickVyTask?: ((task: ProjectTaskCard) => void) | undefined;
  onEditTask: (task: ProjectTaskCard) => void;
  onRemoveTask: (taskId: string) => void;
  isFiltered?: boolean | undefined;
  onOpenAddTask?: (() => void) | undefined;
  onOpenVyPropose?: (() => void) | undefined;
  onOpenFromTemplate?: (() => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  const isCompact = displayPrefs.density === 'compact';

  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [overBucketKey, setOverBucketKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ anchorId: string; place: 'before' | 'after' } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<ProjectTaskCard | null>(null);
  const [openListMenuTaskId, setOpenListMenuTaskId] = useState<string | null>(null);
  const [onboardingQuickAddOpen, setOnboardingQuickAddOpen] = useState(false);
  const [subIssueListMode, setSubIssueListMode] = useState<SubIssueListMode>(defaultSubIssueListMode);
  const [persistedCollapsedCols, togglePersistedCollapsedCol] = useCollapsedBoardColumns(projectId);
  const [localCollapsedCols, setLocalCollapsedCols] = useState<string[]>([]);
  const collapsedColKeys = projectId ? persistedCollapsedCols : localCollapsedCols;
  const toggleColumnCollapsed = (colKey: string) => {
    if (projectId) {
      togglePersistedCollapsedCol(colKey);
      return;
    }
    setLocalCollapsedCols((prev) => (prev.includes(colKey) ? prev.filter((k) => k !== colKey) : [...prev, colKey]));
  };

  const [persistedCollapsedSwimlanes, togglePersistedCollapsedSwimlane] = useCollapsedBoardSwimlanes(projectId);
  const [localCollapsedSwimlanes, setLocalCollapsedSwimlanes] = useState<string[]>([]);
  const collapsedSwimlaneKeys = projectId ? persistedCollapsedSwimlanes : localCollapsedSwimlanes;
  const toggleSwimlaneCollapsed = (laneKey: string) => {
    if (projectId) {
      togglePersistedCollapsedSwimlane(laneKey);
      return;
    }
    setLocalCollapsedSwimlanes((prev) =>
      prev.includes(laneKey) ? prev.filter((k) => k !== laneKey) : [...prev, laneKey],
    );
  };

  const [persistedCollapsedListGroups, togglePersistedCollapsedListGroup] = useCollapsedListGroups(projectId);
  const [localCollapsedListGroups, setLocalCollapsedListGroups] = useState<string[]>([]);
  const collapsedListGroupKeys = projectId ? persistedCollapsedListGroups : localCollapsedListGroups;
  const toggleListGroupCollapsed = (groupKey: string) => {
    if (projectId) {
      togglePersistedCollapsedListGroup(groupKey);
      return;
    }
    setLocalCollapsedListGroups((prev) =>
      prev.includes(groupKey) ? prev.filter((k) => k !== groupKey) : [...prev, groupKey],
    );
  };

  const [pendingBlockedMove, setPendingBlockedMove] = useState<{
    task: ProjectTaskCard;
    nextStatus: TaskStatus;
    column?: ProjectColumn | undefined;
    placement?: TaskPlacement | undefined;
    groupPatch?: TaskGroupSeedPatch | undefined;
  } | null>(null);

  const customColumns = customColumnsProp ?? [];
  const activeCustomFields = customFields.filter((cf) => cf.archivedAt === null);
  const hasCustomColumns = customColumns.length > 0;
  const boardVisibleTasks = filterVisibleProjectTasks(tasks, {
    showCompleted: displayPrefs.showCompleted,
    includeCancelled,
    showSubIssues: displayPrefs.showSubIssues,
  });
  const effectiveBoardGroupBy = displayPrefs.groupBy === 'none' ? 'status' : displayPrefs.groupBy;
  const swimlaneBy =
    displayPrefs.swimlaneBy !== 'none' && displayPrefs.swimlaneBy === effectiveBoardGroupBy
      ? 'none'
      : displayPrefs.swimlaneBy;

  const groupingContext: TaskGroupingContext = {
    seats,
    milestones,
    includeCancelled,
    showEmptyCols: displayPrefs.showEmptyCols,
    showCompleted: displayPrefs.showCompleted,
    labels: {
      status: {
        todo: tt('status.todo'),
        in_progress: tt('status.in_progress'),
        waiting: tt('status.waiting'),
        in_review: tt('status.in_review'),
        done: tt('status.done'),
        cancelled: tt('status.cancelled'),
      },
      priority: {
        none: t('softwareMeta.priorities.none'),
        low: t('softwareMeta.priorities.low'),
        medium: t('softwareMeta.priorities.medium'),
        high: t('softwareMeta.priorities.high'),
        urgent: t('softwareMeta.priorities.urgent'),
      },
      issueType: {
        task: t('softwareMeta.issueTypes.task'),
        bug: t('softwareMeta.issueTypes.bug'),
        feature: t('softwareMeta.issueTypes.feature'),
        improvement: t('softwareMeta.issueTypes.improvement'),
      },
      unassigned: rootAssignee,
      noMilestone: t('softwareMeta.milestoneOptionNone'),
      allTasks: t('display.groupByOptions.none'),
    },
  };

  const rawStatusBuckets = groupBoardTasksByColumn(boardVisibleTasks, customColumns, includeCancelled);
  const allBuckets = displayPrefs.showCompleted
    ? rawStatusBuckets
    : rawStatusBuckets.filter((bucket) =>
        bucket.kind === 'canonical' ? bucket.status !== 'done' : bucket.column.taskStatus !== 'done',
      );
  const buckets = displayPrefs.showEmptyCols ? allBuckets : allBuckets.filter((bucket) => bucket.tasks.length > 0);
  const dynamicBoardBuckets: TaskGroupBucket[] =
    effectiveBoardGroupBy === 'status'
      ? []
      : groupTasksByField(boardVisibleTasks, effectiveBoardGroupBy, groupingContext);
  const boardSwimlanes = buildBoardSwimlanes(boardVisibleTasks, swimlaneBy, groupingContext);
  const knownSeatIds = new Set(seats.map((s) => s.id));
  const hasCollapsedColumns =
    effectiveBoardGroupBy === 'status'
      ? buckets.some((bucket) => collapsedColKeys.includes(bucket.key))
      : dynamicBoardBuckets.some((bucket) => collapsedColKeys.includes(bucket.key));
  const listTasks = filterVisibleProjectTasks(tasks, {
    showCompleted: displayPrefs.showCompleted,
    includeCancelled,
  });
  const taskTitleById = new Map(tasks.map((item) => [item.id, taskTitleText(item)]));
  const hasAnyHierarchy = tasks.some((item) => Boolean(item.parentTaskId) || (item.subIssueCount ?? 0) > 0);
  const effectiveSubIssueListMode: SubIssueListMode = displayPrefs.showSubIssues ? subIssueListMode : 'hide';
  const displayListRows = arrangeListTasksByHierarchy(listTasks, effectiveSubIssueListMode);
  const listReorderPeers = computeListReorderPeers(displayListRows, effectiveSubIssueListMode);
  const listTasksForGrouping =
    effectiveSubIssueListMode === 'hide' ? listTasks.filter((item) => !item.parentTaskId) : listTasks;
  const listGroups: TaskGroupBucket[] =
    displayPrefs.groupBy === 'none'
      ? []
      : groupTasksByField(listTasksForGrouping, displayPrefs.groupBy, groupingContext);
  const selectedSet = new Set(selectedTaskIds);
  const orderedBoardIds: string[] =
    swimlaneBy !== 'none'
      ? boardSwimlanes.flatMap((lane) => {
          if (collapsedSwimlaneKeys.includes(lane.key)) return [];
          if (effectiveBoardGroupBy === 'status') {
            const laneRaw = groupBoardTasksByColumn(lane.tasks, customColumns, includeCancelled);
            const laneFiltered = displayPrefs.showCompleted
              ? laneRaw
              : laneRaw.filter((b) => (b.kind === 'canonical' ? b.status !== 'done' : b.column.taskStatus !== 'done'));
            const laneVisible = displayPrefs.showEmptyCols
              ? laneFiltered
              : laneFiltered.filter((b) => b.tasks.length > 0);
            return laneVisible.flatMap((b) => b.tasks.map((item) => item.id));
          }
          return groupTasksByField(lane.tasks, effectiveBoardGroupBy, groupingContext).flatMap((b) =>
            b.tasks.map((item) => item.id),
          );
        })
      : effectiveBoardGroupBy === 'status'
        ? buckets.flatMap((bucket) =>
            collapsedColKeys.includes(bucket.key) ? [] : bucket.tasks.map((item) => item.id),
          )
        : dynamicBoardBuckets.flatMap((bucket) =>
            collapsedColKeys.includes(bucket.key) ? [] : bucket.tasks.map((item) => item.id),
          );
  const orderedListIds: string[] =
    displayPrefs.groupBy === 'none'
      ? displayListRows.map(({ task }) => task.id)
      : listGroups.flatMap((group) =>
          collapsedListGroupKeys.includes(group.key)
            ? []
            : arrangeListTasksByHierarchy(group.tasks, effectiveSubIssueListMode).map(({ task }) => task.id),
        );
  const showReorder = canEdit && onReorderTask !== undefined;
  const activeQueryClient = useQueryClient();
  const isPendingCreateTask = (taskId: string) => isOptimisticTaskPending(activeQueryClient, taskId);
  const lastHandledMoveSeqRef = useRef<number>(0);

  useEffect(() => {
    if (visibleTaskIdsRef) {
      visibleTaskIdsRef.current = view === 'board' ? orderedBoardIds : orderedListIds;
    }
  }, [visibleTaskIdsRef, view, orderedBoardIds, orderedListIds]);

  useEffect(() => {
    if (!activeTaskId || typeof document === 'undefined') return;
    const activeEl = document.querySelector<HTMLElement>(
      `[data-task-id="${activeTaskId}"][data-kbd-active="true"]`,
    );
    if (!activeEl) return;
    if (typeof activeEl.scrollIntoView === 'function') {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
    if (typeof activeEl.focus === 'function') {
      activeEl.focus({ preventScroll: true });
    }
  }, [activeTaskId, view]);

  const requestMoveStatus = (
    taskId: string,
    nextStatus: TaskStatus,
    placement?: TaskPlacement,
    groupPatch?: TaskGroupSeedPatch,
  ) => {
    if (isPendingCreateTask(taskId)) return;
    const targetTask = tasks.find((item) => item.id === taskId);
    if (targetTask && shouldConfirmBlockedStatusMove(targetTask.status, nextStatus, targetTask.openBlockerCount ?? 0)) {
      setPendingBlockedMove({ task: targetTask, nextStatus, placement, groupPatch });
      return;
    }
    onMoveStatus(taskId, nextStatus, placement);
    if (groupPatch && onUpdateTaskGroupFields) {
      onUpdateTaskGroupFields(taskId, groupPatch);
    }
  };

  const requestMoveColumn = (
    taskId: string,
    column: ProjectColumn,
    placement?: TaskPlacement,
    groupPatch?: TaskGroupSeedPatch,
  ) => {
    if (isPendingCreateTask(taskId)) return;
    if (!onMoveColumn) {
      requestMoveStatus(taskId, column.taskStatus, placement, groupPatch);
      return;
    }
    const targetTask = tasks.find((item) => item.id === taskId);
    if (targetTask && shouldConfirmBlockedStatusMove(targetTask.status, column.taskStatus, targetTask.openBlockerCount ?? 0)) {
      setPendingBlockedMove({ task: targetTask, nextStatus: column.taskStatus, column, placement, groupPatch });
      return;
    }
    onMoveColumn(taskId, column, placement);
    if (groupPatch && onUpdateTaskGroupFields) {
      onUpdateTaskGroupFields(taskId, groupPatch);
    }
  };

  const clearDrag = () => {
    setDraggingId(null);
    setOverBucketKey(null);
    setDropTarget(null);
  };

  const moveAcrossBuckets = (
    taskId: string,
    bucket: BoardBucket,
    placement?: TaskPlacement,
    groupPatch?: TaskGroupSeedPatch,
  ) => {
    if (bucket.kind === 'custom' && onMoveColumn) {
      requestMoveColumn(taskId, bucket.column, placement, groupPatch);
      return;
    }
    const nextStatus = bucket.kind === 'canonical' ? bucket.status : bucket.column.taskStatus;
    requestMoveStatus(taskId, nextStatus, placement, groupPatch);
  };

  useEffect(() => {
    if (!columnMoveRequest || columnMoveRequest.seq === lastHandledMoveSeqRef.current) return;
    if (!canEdit) {
      lastHandledMoveSeqRef.current = columnMoveRequest.seq;
      onColumnMoveHandled?.();
      return;
    }
    const task = tasks.find((item) => item.id === columnMoveRequest.taskId);
    if (!task) return;
    if (task.checkedOut || isPendingCreateTask(task.id)) {
      lastHandledMoveSeqRef.current = columnMoveRequest.seq;
      onColumnMoveHandled?.();
      return;
    }
    if (view === 'board' && effectiveBoardGroupBy !== 'status') {
      const currentKey = taskGroupKeyForField(task, effectiveBoardGroupBy, knownSeatIds);
      const currentIdx = dynamicBoardBuckets.findIndex((b) => b.key === currentKey);
      if (currentIdx === -1) return;
      lastHandledMoveSeqRef.current = columnMoveRequest.seq;
      onColumnMoveHandled?.();
      if (!onUpdateTaskGroupFields) return;
      const targetDynamic = dynamicBoardBuckets[currentIdx + columnMoveRequest.delta];
      if (!targetDynamic || targetDynamic.readOnly) return;
      const nextPatch = targetDynamic.seedPatch;
      queueMicrotask(() => {
        onUpdateTaskGroupFields(task.id, nextPatch);
      });
      return;
    }
    const currentKey = bucketKeyOfTask(task, customColumns);
    const currentIdx = allBuckets.findIndex((b) => b.key === currentKey);
    if (currentIdx === -1) return;
    lastHandledMoveSeqRef.current = columnMoveRequest.seq;
    onColumnMoveHandled?.();
    const targetBucket = allBuckets[currentIdx + columnMoveRequest.delta];
    if (!targetBucket) return;
    queueMicrotask(() => {
      moveAcrossBuckets(task.id, targetBucket);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [columnMoveRequest, canEdit, tasks]);

  const handleDropOnBucket = (e: DragEvent<HTMLElement>, bucket: BoardBucket) => {
    e.preventDefault();
    const droppedId = e.dataTransfer.getData('text/plain') || draggingId;
    clearDrag();
    if (!canEdit || !droppedId) return;
    const task = tasks.find((item) => item.id === droppedId);
    if (!task || isPendingCreateTask(task.id)) return;
    const currentKey = bucketKeyOfTask(task, customColumns);
    if (currentKey === bucket.key) {
      if (!customSortActive && onReorderTask) {
        const items = bucket.tasks;
        const last = items[items.length - 1];
        if (last && last.id !== droppedId && !isPendingCreateTask(last.id)) {
          onReorderTask(droppedId, { place: 'after', anchorId: last.id });
        }
      }
      return;
    }
    if (task.checkedOut) return;
    moveAcrossBuckets(droppedId, bucket);
  };

  const handleDragOverCard = (e: DragEvent<HTMLLIElement>, targetTask: ProjectTaskCard, targetIndex: number, targetBucket: BoardBucket) => {
    if (!canEdit || !draggingId || draggingId === targetTask.id) return;
    const draggingTask = tasks.find((item) => item.id === draggingId);
    if (!draggingTask || isPendingCreateTask(draggingTask.id)) return;
    const draggingKey = bucketKeyOfTask(draggingTask, customColumns);
    const sameColumn = draggingKey === targetBucket.key;
    if (sameColumn && (customSortActive || !onReorderTask)) return;
    if (!sameColumn && draggingTask.checkedOut) return;
    if (isPendingCreateTask(targetTask.id)) {
      if (sameColumn) return;
      e.preventDefault();
      e.stopPropagation();
      setOverBucketKey((cur) => (cur === targetBucket.key ? cur : targetBucket.key));
      setDropTarget((cur) => (cur ? null : cur));
      return;
    }
    const columnItems = targetBucket.tasks;
    const draggingIndex = sameColumn ? columnItems.findIndex((item) => item.id === draggingId) : -1;
    const place = dropPlaceForCard(e, sameColumn, draggingIndex, targetIndex);
    e.preventDefault();
    e.stopPropagation();
    setOverBucketKey((cur) => (cur === targetBucket.key ? cur : targetBucket.key));
    setDropTarget((cur) => (cur?.anchorId === targetTask.id && cur.place === place ? cur : { anchorId: targetTask.id, place }));
  };

  const handleDropOnCard = (e: DragEvent<HTMLLIElement>, targetTask: ProjectTaskCard, targetIndex: number, targetBucket: BoardBucket) => {
    e.preventDefault();
    e.stopPropagation();
    const droppedId = e.dataTransfer.getData('text/plain') || draggingId;
    clearDrag();
    if (!canEdit || !droppedId || droppedId === targetTask.id) return;
    const droppedTask = tasks.find((item) => item.id === droppedId);
    if (!droppedTask || isPendingCreateTask(droppedTask.id)) return;
    const droppedKey = bucketKeyOfTask(droppedTask, customColumns);
    const sameColumn = droppedKey === targetBucket.key;
    const columnItems = targetBucket.tasks;
    const draggingIndex = sameColumn ? columnItems.findIndex((item) => item.id === droppedId) : -1;
    const place = dropPlaceForCard(e, sameColumn, draggingIndex, targetIndex);
    if (sameColumn) {
      if (customSortActive || !onReorderTask || isPendingCreateTask(targetTask.id)) return;
      if (place === 'before' && columnItems[targetIndex - 1]?.id === droppedId) return;
      if (place === 'after' && columnItems[targetIndex + 1]?.id === droppedId) return;
      onReorderTask(droppedId, { place, anchorId: targetTask.id });
      return;
    }
    if (droppedTask.checkedOut) return;
    const safePlacement =
      !customSortActive && onReorderTask && !isPendingCreateTask(targetTask.id)
        ? { place, anchorId: targetTask.id }
        : undefined;
    moveAcrossBuckets(droppedId, targetBucket, safePlacement);
  };

  const handleDropOnDynamicBucket = (
    e: DragEvent<HTMLElement>,
    bucket: TaskGroupBucket,
    lane?: { key: string; patch: TaskGroupSeedPatch; readOnly?: boolean | undefined } | undefined,
  ) => {
    e.preventDefault();
    const droppedId = e.dataTransfer.getData('text/plain') || draggingId;
    clearDrag();
    if (!canEdit || !droppedId || !onUpdateTaskGroupFields) return;
    const task = tasks.find((item) => item.id === droppedId);
    if (!task || task.checkedOut || isPendingCreateTask(task.id)) return;
    const colKeyChanged =
      effectiveBoardGroupBy !== 'status' &&
      taskGroupKeyForField(task, effectiveBoardGroupBy, knownSeatIds) !== bucket.key;
    const laneKeyChanged =
      swimlaneBy !== 'none' &&
      lane !== undefined &&
      taskGroupKeyForField(task, swimlaneBy, knownSeatIds) !== lane.key;
    if ((colKeyChanged && bucket.readOnly) || (laneKeyChanged && lane?.readOnly)) return;
    const patch: TaskGroupSeedPatch = {
      ...(laneKeyChanged && lane ? lane.patch : {}),
      ...(colKeyChanged ? bucket.seedPatch : {}),
    };
    if (Object.keys(patch).length === 0) return;
    onUpdateTaskGroupFields(droppedId, patch);
  };

  const handleDropOnSwimlaneStatusBucket = (
    e: DragEvent<HTMLElement>,
    bucket: BoardBucket,
    laneKey: string,
    lanePatch: TaskGroupSeedPatch,
    laneReadOnly?: boolean | undefined,
  ) => {
    e.preventDefault();
    const droppedId = e.dataTransfer.getData('text/plain') || draggingId;
    clearDrag();
    if (!canEdit || !droppedId) return;
    const task = tasks.find((item) => item.id === droppedId);
    if (!task || task.checkedOut || isPendingCreateTask(task.id)) return;
    const currentStatusKey = bucketKeyOfTask(task, customColumns);
    const statusChanged = currentStatusKey !== bucket.key;
    const laneChanged =
      swimlaneBy !== 'none' &&
      taskGroupKeyForField(task, swimlaneBy, knownSeatIds) !== laneKey;
    if (laneChanged && laneReadOnly) return;
    const groupPatch = laneChanged && onUpdateTaskGroupFields ? lanePatch : undefined;
    if (statusChanged) {
      moveAcrossBuckets(droppedId, bucket, undefined, groupPatch);
      return;
    }
    if (groupPatch && onUpdateTaskGroupFields) {
      onUpdateTaskGroupFields(droppedId, groupPatch);
    }
  };

  const boardScrollRef = useRef<HTMLDivElement>(null);
  const columnRefs = useRef<Record<string, HTMLElement | null>>({});
  const [activeMobileColKey, setActiveMobileColKey] = useState<string | null>(null);

  const mobileNavColumns =
    effectiveBoardGroupBy === 'status'
      ? buckets.map((bucket) => ({
          key: bucket.key,
          title: bucket.kind === 'custom' ? bucket.column.name : tt(`status.${bucket.status}`),
          dotClass: bucket.kind === 'custom' ? COLUMN_COLOR_DOT_CLASS[bucket.column.color] : COLUMN_DOT_CLASS[bucket.status],
          count: bucket.tasks.length,
        }))
      : dynamicBoardBuckets.map((bucket) => ({
          key: bucket.key,
          title: bucket.label,
          dotClass: bucket.dotClass ?? 'bg-muted-foreground/50',
          count: bucket.tasks.length,
        }));

  const effectiveMobileColKey =
    activeMobileColKey && mobileNavColumns.some((b) => b.key === activeMobileColKey)
      ? activeMobileColKey
      : (mobileNavColumns[0]?.key ?? null);

  const scrollToMobileColumn = (bucketKey: string) => {
    setActiveMobileColKey(bucketKey);
    const targetEl = columnRefs.current[bucketKey];
    if (targetEl && typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' });
    }
  };

  const handleBoardScroll = () => {
    const container = boardScrollRef.current;
    if (!container || mobileNavColumns.length === 0) return;
    const containerLeft = container.getBoundingClientRect().left;
    let closestKey: string | null = null;
    let closestDist = Number.POSITIVE_INFINITY;
    for (const col of mobileNavColumns) {
      const el = columnRefs.current[col.key];
      if (!el) continue;
      const dist = Math.abs(el.getBoundingClientRect().left - containerLeft);
      if (dist < closestDist) {
        closestDist = dist;
        closestKey = col.key;
      }
    }
    if (closestKey && closestKey !== activeMobileColKey) {
      setActiveMobileColKey(closestKey);
    }
  };

  const renderDynamicBoardColumn = (
    bucket: TaskGroupBucket,
    opts?: {
      laneKey?: string | undefined;
      lanePatch?: TaskGroupSeedPatch | undefined;
      laneReadOnly?: boolean | undefined;
      compactWidth?: boolean | undefined;
    },
  ) => {
    const colDragKey = opts?.laneKey ? `${opts.laneKey}::${bucket.key}` : bucket.key;
    const items = bucket.tasks;
    const isOver = overBucketKey === colDragKey;
    const isCollapsed = !opts?.laneKey && collapsedColKeys.includes(bucket.key);
    const dotClass = bucket.dotClass ?? 'bg-muted-foreground/50';
    const mergedSeed: TaskGroupSeedPatch = { ...opts?.lanePatch, ...bucket.seedPatch };
    const quickAddKey = opts?.laneKey ? `quick-add-${opts.laneKey}-${bucket.key}` : `quick-add-${bucket.key}`;
    const cellReadOnly = Boolean(bucket.readOnly || opts?.laneReadOnly);

    return (
      <section
        key={colDragKey}
        ref={
          opts?.laneKey
            ? undefined
            : (el) => {
                columnRefs.current[bucket.key] = el;
              }
        }
        aria-label={t('board.columnLabel', { status: bucket.label })}
        data-testid="project-column"
        data-group-key={bucket.key}
        data-collapsed={isCollapsed ? 'true' : 'false'}
        data-drop-over={isOver ? 'true' : undefined}
        onDragEnter={(e) => {
          if (canEdit && !cellReadOnly) e.preventDefault();
        }}
        onDragOver={(e) => {
          if (!canEdit || !onUpdateTaskGroupFields || cellReadOnly) return;
          e.preventDefault();
          setOverBucketKey((cur) => (cur === colDragKey ? cur : colDragKey));
          setDropTarget((cur) => (cur ? null : cur));
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setOverBucketKey((cur) => (cur === colDragKey ? null : cur));
          }
        }}
        onDrop={(e) =>
          handleDropOnDynamicBucket(
            e,
            bucket,
            opts?.laneKey && opts.lanePatch
              ? { key: opts.laneKey, patch: opts.lanePatch, readOnly: opts.laneReadOnly }
              : undefined,
          )
        }
        className={`project-board-column flex min-w-0 flex-col rounded-xl border bg-muted/35 transition-colors max-md:w-[85vw] max-md:max-w-[320px] max-md:shrink-0 max-md:snap-start ${
          isCollapsed
            ? 'p-1.5 md:w-12 md:shrink-0 md:items-center md:py-2.5'
            : opts?.compactWidth
              ? `${isCompact ? 'p-2.5 md:p-2' : 'p-2.5'} md:w-72 md:shrink-0`
              : hasCollapsedColumns
                ? `${isCompact ? 'p-2.5 md:p-2' : 'p-2.5'} md:min-w-64 md:flex-1`
                : `${isCompact ? 'p-2.5 md:p-2' : 'p-2.5'} md:w-72 md:shrink-0`
        } ${isOver ? 'border-primary bg-primary/8 ring-2 ring-primary/40 shadow-xs' : 'border-border'}`}
      >
        {isCollapsed ? (
          <div className="flex items-center justify-between gap-2 md:flex-col md:justify-start md:gap-2.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    aria-expanded={false}
                    aria-label={t('board.expandColumn', { status: bucket.label })}
                    data-testid={`column-collapse-toggle-${bucket.key}`}
                    onClick={() => toggleColumnCollapsed(bucket.key)}
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                  />
                }
              >
                <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                  <path d="M6 3.5L10.5 8L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </TooltipTrigger>
              <TooltipContent>{t('board.expandColumn', { status: bucket.label })}</TooltipContent>
            </Tooltip>
            <div className="flex min-w-0 items-center gap-2 md:flex-col">
              <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
              <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                {items.length}
              </Badge>
              <h2 className="truncate text-xs font-semibold text-foreground md:[writing-mode:vertical-rl] md:rotate-180 md:py-1">
                {bucket.label}
              </h2>
            </div>
          </div>
        ) : (
          <>
            <header className={`${isCompact ? 'mb-2.5 md:mb-1.5' : 'mb-2.5'} flex items-center justify-between gap-1.5 px-1`}>
              <div className="flex min-w-0 items-center gap-2">
                <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                <h2 className="truncate text-xs font-semibold text-foreground">{bucket.label}</h2>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                  {items.length}
                </Badge>
                {!opts?.laneKey && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <button
                          type="button"
                          aria-expanded={true}
                          aria-label={t('board.collapseColumn', { status: bucket.label })}
                          data-testid={`column-collapse-toggle-${bucket.key}`}
                          onClick={() => toggleColumnCollapsed(bucket.key)}
                          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6 md:min-h-0 md:min-w-0"
                        />
                      }
                    >
                      <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                        <path d="M10 3.5L5.5 8L10 12.5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    </TooltipTrigger>
                    <TooltipContent>{t('board.collapseColumn', { status: bucket.label })}</TooltipContent>
                  </Tooltip>
                )}
              </div>
            </header>

            <ul className={isCompact ? 'space-y-2 md:space-y-1.5' : 'space-y-2'} aria-label={bucket.label}>
              {items.length === 0 ? (
                <li className="rounded-lg border border-dashed border-border/70 px-3 py-5 text-center text-xs text-muted-foreground">
                  {t('board.emptyColumn')}
                </li>
              ) : (
                items.map((task) => (
                  <TaskBoardCard
                    key={task.id}
                    slug={slug}
                    projectId={projectId}
                    task={task}
                    seats={seats}
                    milestones={milestones}
                    customColumns={customColumns}
                    customFields={activeCustomFields}
                    displayPrefs={displayPrefs}
                    canEdit={canEdit}
                    includeCancelled={includeCancelled}
                    pointsEnabled={pointsEnabled}
                    cyclesEnabled={cyclesEnabled}
                    githubEnabled={githubEnabled}
                    cycleName={task.cycleId ? cycleNamesById?.get(task.cycleId) : undefined}
                    parentTitle={task.parentTaskId ? taskTitleById.get(task.parentTaskId) : undefined}
                    dragging={draggingId === task.id}
                    dropEdge={null}
                    selected={selectedSet.has(task.id)}
                    kbdActive={activeTaskId === task.id}
                    onToggleSelect={
                      onToggleTaskSelect
                        ? (shiftKey) =>
                            onToggleTaskSelect(task.id, { shiftKey, orderedIds: orderedBoardIds })
                        : undefined
                    }
                    canMoveUp={false}
                    canMoveDown={false}
                    isSecondInColumn={false}
                    isSecondToLastInColumn={false}
                    customSortActive={customSortActive}
                    showReorder={false}
                    onDragStart={() => setDraggingId(task.id)}
                    onDragEnd={clearDrag}
                    onDragOverCard={() => undefined}
                    onDropOnCard={() => undefined}
                    onMoveUp={() => undefined}
                    onMoveDown={() => undefined}
                    onMoveStatus={(taskId, nextStatus) => requestMoveStatus(taskId, nextStatus)}
                    onMoveColumn={onMoveColumn ? (taskId, col) => requestMoveColumn(taskId, col) : undefined}
                    onSetTaskPoints={onSetTaskPoints}
                    onTitleSaved={onTitleSaved}
                    onQuickVy={onQuickVyTask}
                    onEdit={onEditTask}
                    onRemove={setConfirmRemove}
                  />
                ))
              )}
            </ul>

            {canEdit && !cellReadOnly && (
              <div className="mt-2 pt-1">
                <QuickAddTask
                  slug={slug}
                  projectId={projectId}
                  status="todo"
                  seedPatch={mergedSeed}
                  quickAddTestId={quickAddKey}
                  seats={seats}
                  labels={labels}
                  milestones={milestones}
                  issueTemplates={issueTemplates}
                  busy={creatingTask}
                  onCreate={onCreateTask}
                />
              </div>
            )}
          </>
        )}
      </section>
    );
  };

  const renderListRow = (
    task: ProjectTaskCard,
    isChildRow: boolean,
    peer: ListRowReorderPeers | undefined,
  ) => {
    const prev = peer?.prev;
    const next = peer?.next;
    const isSecondInGroup = peer?.isSecondInGroup ?? false;
    const isSecondToLastInGroup = peer?.isSecondToLastInGroup ?? false;
    const parentTitle = task.parentTaskId ? taskTitleById.get(task.parentTaskId) : undefined;
    const indentedChild = isChildRow && subIssueListMode === 'grouped';
    const rowSelected = selectedSet.has(task.id);
    const rowKbdActive = activeTaskId === task.id;
    const rowMenuOpen = openListMenuTaskId === task.id;
    const pendingCreate = isPendingCreateTask(task.id);
    const prevPending = prev ? isPendingCreateTask(prev.id) : false;
    const nextPending = next ? isPendingCreateTask(next.id) : false;
    const resolvedListColId = hasCustomColumns ? resolveBoardColumnId(customColumns, task) : null;
    return (
      <li
        key={task.id}
        data-testid={indentedChild ? 'list-sub-issue-row' : 'project-list-row'}
        data-task-id={task.id}
        data-vt-task-id={task.id}
        data-density={displayPrefs.density}
        data-pending-create={pendingCreate ? 'true' : undefined}
        aria-busy={pendingCreate ? 'true' : undefined}
        data-task-status={task.status}
        data-kbd-active={rowKbdActive ? 'true' : undefined}
        tabIndex={rowKbdActive ? 0 : -1}
        className={`project-list-row vt-card group flex min-h-11 flex-wrap items-center justify-between gap-2 ${
          isCompact ? 'px-3 py-1.5 md:min-h-9 md:px-2.5 md:py-1' : 'px-3 py-1.5'
        } transition-colors hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none ${
          pendingCreate ? 'opacity-85' : ''
        } ${
          indentedChild ? 'border-l-2 border-l-primary/40 bg-muted/10 pl-8' : ''
        } ${rowSelected ? 'bg-primary/5 ring-1 ring-inset ring-primary/50' : ''} ${
          rowKbdActive ? 'ring-2 ring-inset ring-primary' : ''
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:min-w-48">
          {canEdit && onToggleTaskSelect && (
            <button
              type="button"
              role="checkbox"
              disabled={pendingCreate}
              aria-checked={rowSelected}
              aria-label={t('softwareMeta.bulk.selectTaskAria', { title: taskTitleText(task) })}
              data-testid="task-bulk-select"
              data-task-id={task.id}
              onClick={(e) => {
                e.stopPropagation();
                if (pendingCreate) return;
                onToggleTaskSelect(task.id, {
                  shiftKey: e.shiftKey,
                  orderedIds: orderedListIds,
                });
              }}
              className={`grid size-11 shrink-0 place-items-center rounded text-muted-foreground transition-opacity hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-6 ${
                rowSelected || rowMenuOpen
                  ? 'opacity-100'
                  : 'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <span
                aria-hidden="true"
                className={`grid size-4 place-items-center rounded-[4px] border transition-colors ${
                  rowSelected
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-input bg-background'
                }`}
              >
                {rowSelected && <span className="text-xs leading-none font-bold">✓</span>}
              </span>
            </button>
          )}
          {indentedChild && (
            <ProjectIcon name="cornerDownRight" className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          <ListRowStatusControl
            task={task}
            customColumns={customColumns}
            canEdit={canEdit}
            includeCancelled={includeCancelled}
            onMoveStatus={(taskId, nextStatus) => requestMoveStatus(taskId, nextStatus)}
            onMoveColumn={onMoveColumn ? (taskId, col) => requestMoveColumn(taskId, col) : undefined}
          />
          {displayPrefs.properties.id && githubEnabled && task.taskKey && (
            <Badge variant="outline" className="h-5 shrink-0 px-1.5 font-mono text-xs" data-testid="task-github-key">
              {task.taskKey}
            </Badge>
          )}
          <ListRowTitleCell
            slug={slug}
            projectId={projectId}
            task={task}
            canEdit={canEdit}
            pendingCreate={pendingCreate}
            onTitleSaved={onTitleSaved}
          />
        </div>

        <div className="flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5 max-sm:w-full max-sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            {task.tainted && (
              <Tooltip>
                <TooltipTrigger render={<Badge variant="warning" className="h-5 px-1.5 text-xs" />}>
                  {t('task.tainted')}
                </TooltipTrigger>
                <TooltipContent>{t('task.taintedHint')}</TooltipContent>
              </Tooltip>
            )}
            {task.checkedOut && (
              <Tooltip>
                <TooltipTrigger render={<Badge variant="brand" className="h-5 gap-1 px-1.5 text-xs" />}>
                  <ProjectIcon name="bot" className="size-3" />
                  <span>{t('task.checkedOut')}</span>
                </TooltipTrigger>
                <TooltipContent>{t('task.checkedOutLocked')}</TooltipContent>
              </Tooltip>
            )}
            {task.recurrence && (
              <Badge variant="outline" className="h-5 gap-1 px-1.5 text-xs" data-testid="task-recurrence-badge">
                <ProjectIcon name="repeat" className="size-3" />
                <span>{formatRecurrenceBadgeLabel(task.recurrence, t)}</span>
              </Badge>
            )}
            {displayPrefs.properties.dependencies && (task.openBlockerCount ?? 0) > 0 && (
              <Badge variant="warning" className="h-5 gap-1 px-1.5 text-xs tabular-nums" data-testid="task-blocked-by-badge">
                <ProjectIcon name="link" className="size-3" />
                <span>{t('dependencies.cardBlockedByBadge', { count: task.openBlockerCount ?? 0 })}</span>
              </Badge>
            )}
            {displayPrefs.properties.dependencies && (task.blockingCount ?? 0) > 0 && (
              <Badge variant="outline" className="h-5 gap-1 px-1.5 text-xs tabular-nums" data-testid="task-blocking-badge">
                <ProjectIcon name="arrowUp" className="size-3" />
                <span>{t('dependencies.cardBlockingBadge', { count: task.blockingCount ?? 0 })}</span>
              </Badge>
            )}
            {displayPrefs.properties.milestone && cyclesEnabled && task.cycleId && cycleNamesById?.get(task.cycleId) && (
              <Badge variant="outline" className="h-5 px-1.5 text-xs" data-testid="task-cycle-badge">
                {cycleNamesById.get(task.cycleId)}
              </Badge>
            )}
            <TaskSoftwareMetaBadges
              task={task}
              projectId={projectId}
              milestones={milestones}
              canEdit={canEdit}
              parentTitle={parentTitle}
              displayPrefs={displayPrefs}
              hideEmptyMetaUntilHover
            />
            <StoryPointsChip
              task={task}
              pointsEnabled={pointsEnabled && displayPrefs.properties.estimates}
              canEdit={canEdit}
              onSetTaskPoints={onSetTaskPoints}
            />
            {displayPrefs.properties.assignee && (
              <InlineAssigneeEditor task={task} projectId={projectId} seats={seats} canEdit={canEdit} variant="list" />
            )}
            {displayPrefs.properties.dueDate && (
              <InlineDueDateEditor task={task} projectId={projectId} canEdit={canEdit} variant="list" />
            )}
            {displayPrefs.showSubIssues && displayPrefs.properties.subIssues && (
              <TaskChecklistBadge steps={task.checklist ?? []} className="inline-flex items-center gap-1 tabular-nums" />
            )}
            {task.commentCount > 0 && (
              <span className="inline-flex items-center gap-1 tabular-nums">
                <NavIcon name="comments" className="size-3.5" />
                <span>{task.commentCount}</span>
              </span>
            )}
            {githubEnabled && displayPrefs.properties.github && (task.githubLinkCount ?? 0) > 0 && (
              <Badge
                variant="outline"
                className="h-5 gap-1 px-1.5 text-xs tabular-nums"
                data-testid="task-github-link-count"
              >
                <ProjectIcon name="link" className="size-3" />
                <span>
                  {task.githubProvider
                    ? t('github.cardLinksProviderBadge', {
                        provider: gitProviderDisplayName(task.githubProvider),
                        count: task.githubLinkCount ?? 0,
                      })
                    : t('github.cardLinksBadge', { count: task.githubLinkCount ?? 0 })}
                </span>
              </Badge>
            )}
            {githubEnabled && displayPrefs.properties.github && shortCommitSha(task.githubLatestCommitSha) && (
              (() => {
                const sha = shortCommitSha(task.githubLatestCommitSha) ?? '';
                const commitLabel = task.githubLatestCommitMessage ? `${sha} ${task.githubLatestCommitMessage}` : sha;
                return (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Badge
                          variant="outline"
                          className="h-5 px-1.5 font-mono text-xs"
                          data-testid="task-git-commit-badge"
                        />
                      }
                    >
                      {sha}
                    </TooltipTrigger>
                    <TooltipContent>{commitLabel}</TooltipContent>
                  </Tooltip>
                );
              })()
            )}
            {displayPrefs.properties.customFields &&
              activeCustomFields.map((cf) => {
                const val = (task.customFields ?? []).find((item) => item.fieldId === cf.id);
                return (
                  <ProjectListInlineCustomFieldCell
                    key={cf.id}
                    slug={slug}
                    projectId={projectId}
                    taskId={task.id}
                    taskTitle={taskTitleText(task)}
                    field={cf}
                    value={val}
                    canEdit={canEdit}
                    checkedOut={task.checkedOut || pendingCreate}
                    formatDate={(iso) => f.date(iso)}
                  />
                );
              })}
          </div>

          {canEdit && (
            <div
              className={`flex shrink-0 items-center gap-0.5 transition-opacity ${
                rowMenuOpen
                  ? 'opacity-100'
                  : 'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 focus-within:opacity-100'
              }`}
            >
              {showReorder && (
                <>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={customSortActive || prev === undefined || pendingCreate || prevPending}
                          aria-label={t('task.moveUpOf', { title: taskTitleText(task) })}
                          data-testid="move-task-up"
                          onClick={(e) => {
                            if (!customSortActive && onReorderTask && prev && !pendingCreate && !prevPending) {
                              if (isSecondInGroup) focusSiblingAfterBoundaryMove(e.currentTarget, 'up');
                              onReorderTask(task.id, { place: 'before', anchorId: prev.id });
                            }
                          }}
                          className="size-11 p-0 md:size-7"
                        />
                      }
                    >
                      <ProjectIcon name="arrowUp" className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent>{customSortActive ? t('task.reorderDisabledBySort') : t('task.moveUp')}</TooltipContent>
                  </Tooltip>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={customSortActive || next === undefined || pendingCreate || nextPending}
                          aria-label={t('task.moveDownOf', { title: taskTitleText(task) })}
                          data-testid="move-task-down"
                          onClick={(e) => {
                            if (!customSortActive && onReorderTask && next && !pendingCreate && !nextPending) {
                              if (isSecondToLastInGroup) focusSiblingAfterBoundaryMove(e.currentTarget, 'down');
                              onReorderTask(task.id, { place: 'after', anchorId: next.id });
                            }
                          }}
                          className="size-11 p-0 md:size-7"
                        />
                      }
                    >
                      <ProjectIcon name="arrowDown" className="size-3.5" />
                    </TooltipTrigger>
                    <TooltipContent>{customSortActive ? t('task.reorderDisabledBySort') : t('task.moveDown')}</TooltipContent>
                  </Tooltip>
                </>
              )}
              <TaskCardOverflowMenu
                task={task}
                customColumns={customColumns}
                resolvedColumnId={resolvedListColId}
                triggerTestId="list-row-menu-trigger"
                contentTestId="list-row-menu-content"
                includeVyItem
                pendingCreate={pendingCreate}
                open={rowMenuOpen}
                onOpenChange={(nextOpen) => setOpenListMenuTaskId(nextOpen ? task.id : null)}
                onMoveStatus={(taskId, nextStatus) => requestMoveStatus(taskId, nextStatus)}
                onMoveColumn={onMoveColumn ? (taskId, col) => requestMoveColumn(taskId, col) : undefined}
                onEdit={onEditTask}
                onQuickVy={onQuickVyTask}
                onRemove={setConfirmRemove}
              />
            </div>
          )}
        </div>
      </li>
    );
  };

  const showOnboardingCanvas =
    tasks.length === 0 &&
    !isFiltered &&
    (view === 'board' || view === 'list') &&
    displayPrefs.showEmptyCols;

  return (
    <>
      {confirmRemove && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirmRemove(null);
          }}
          destructive
          title={t('task.removeConfirmTitle')}
          description={t('task.removeConfirmDesc', { title: taskTitleText(confirmRemove) })}
          confirm={t('task.removeConfirmBtn')}
          onConfirm={() => {
            onRemoveTask(confirmRemove.id);
            setConfirmRemove(null);
          }}
        />
      )}
      {pendingBlockedMove && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setPendingBlockedMove(null);
          }}
          title={t('dependencies.moveBlockedTitle')}
          description={t('dependencies.moveBlockedDesc', {
            title: taskTitleText(pendingBlockedMove.task),
            count: pendingBlockedMove.task.openBlockerCount ?? 0,
          })}
          confirm={t('dependencies.moveBlockedConfirm')}
          onConfirm={() => {
            if (pendingBlockedMove.column && onMoveColumn) {
              onMoveColumn(pendingBlockedMove.task.id, pendingBlockedMove.column, pendingBlockedMove.placement);
            } else {
              onMoveStatus(
                pendingBlockedMove.task.id,
                pendingBlockedMove.nextStatus,
                pendingBlockedMove.placement,
              );
            }
            if (pendingBlockedMove.groupPatch && onUpdateTaskGroupFields) {
              onUpdateTaskGroupFields(pendingBlockedMove.task.id, pendingBlockedMove.groupPatch);
            }
            setPendingBlockedMove(null);
          }}
        />
      )}

      {canEdit && customSortActive && (
        <p className="text-xs text-muted-foreground" data-testid="reorder-disabled-hint">
          {t('task.reorderDisabledHint')}
        </p>
      )}

      {showOnboardingCanvas ? (
        canEdit ? (
          <div
            data-testid="project-empty-onboarding"
            className="mx-auto my-6 flex max-w-xl flex-col items-center justify-center gap-4 rounded-xl border border-border bg-card px-6 py-12 text-center"
          >
            <div className="flex size-11 items-center justify-center rounded-full border border-border bg-muted/50 text-primary">
              <ProjectIcon name="board" className="size-5" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-base font-semibold text-foreground">{t('board.emptyCanvasTitle')}</h2>
              <p className="text-xs leading-relaxed text-muted-foreground">{t('board.emptyCanvasHint')}</p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button
                type="button"
                size="sm"
                data-testid="empty-onboarding-add-task"
                onClick={() => {
                  if (onOpenAddTask) onOpenAddTask();
                  else setOnboardingQuickAddOpen((prev) => !prev);
                }}
                className="min-h-11 gap-1.5 px-3.5 text-xs md:min-h-9"
              >
                <ProjectIcon name="plus" className="size-3.5" />
                <span>{t('board.emptyCanvasAddTask')}</span>
              </Button>
              {onOpenVyPropose && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="empty-onboarding-vy-propose"
                  onClick={onOpenVyPropose}
                  className="min-h-11 gap-1.5 px-3.5 text-xs md:min-h-9"
                >
                  <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
                  <span>{t('board.emptyCanvasVyPropose')}</span>
                </Button>
              )}
              {onOpenFromTemplate && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="empty-onboarding-template"
                  onClick={onOpenFromTemplate}
                  className="min-h-11 gap-1.5 px-3.5 text-xs md:min-h-9"
                >
                  <ProjectIcon name="template" className="size-3.5" />
                  <span>{t('board.emptyCanvasFromTemplate')}</span>
                </Button>
              )}
            </div>
            {onboardingQuickAddOpen && !onOpenAddTask && (
              <div className="w-full max-w-md pt-2 text-left">
                <QuickAddTask
                  slug={slug}
                  projectId={projectId}
                  status="todo"
                  seats={seats}
                  labels={labels}
                  milestones={milestones}
                  issueTemplates={issueTemplates}
                  busy={creatingTask}
                  onCreate={onCreateTask}
                />
              </div>
            )}
          </div>
        ) : (
          <Empty title={t('detail.emptyBoard')} hint={t('detail.emptyBoardHint')} />
        )
      ) : view === 'board' ? (
        swimlaneBy !== 'none' ? (
          boardSwimlanes.length === 0 ? (
            <div
              data-testid="project-board-all-columns-empty"
              className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center"
            >
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">{t('board.allColumnsEmptyTitle')}</p>
                <p className="text-xs text-muted-foreground">{t('board.allColumnsEmptyHint')}</p>
              </div>
              {onShowEmptyCols && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onShowEmptyCols}
                  data-testid="board-show-empty-cols-btn"
                  className="min-h-11 md:min-h-8"
                >
                  {t('board.showEmptyColsBtn')}
                </Button>
              )}
            </div>
          ) : (
            <div data-testid="project-board" data-density={displayPrefs.density} className="min-w-0 space-y-4">
              {boardSwimlanes.map((lane) => {
                const isLaneCollapsed = collapsedSwimlaneKeys.includes(lane.key);
                const laneDotClass = lane.dotClass ?? 'bg-muted-foreground/50';
                const laneRawStatusBuckets =
                  effectiveBoardGroupBy === 'status'
                    ? groupBoardTasksByColumn(lane.tasks, customColumns, includeCancelled)
                    : [];
                const laneStatusBuckets =
                  effectiveBoardGroupBy === 'status'
                    ? (displayPrefs.showCompleted
                        ? laneRawStatusBuckets
                        : laneRawStatusBuckets.filter((b) =>
                            b.kind === 'canonical' ? b.status !== 'done' : b.column.taskStatus !== 'done',
                          ))
                    : [];
                const laneVisibleStatusBuckets = displayPrefs.showEmptyCols
                  ? laneStatusBuckets
                  : laneStatusBuckets.filter((b) => b.tasks.length > 0);
                const laneDynamicBuckets =
                  effectiveBoardGroupBy === 'status'
                    ? []
                    : groupTasksByField(lane.tasks, effectiveBoardGroupBy, groupingContext);

                return (
                  <section
                    key={lane.key}
                    data-testid={`board-swimlane-${lane.key}`}
                    data-collapsed={isLaneCollapsed ? 'true' : 'false'}
                    aria-label={lane.label}
                    className="overflow-hidden rounded-xl border border-border bg-muted/15"
                  >
                    <header className="flex items-center justify-between gap-2 border-b border-border/70 bg-muted/30 px-3 py-2">
                      <button
                        type="button"
                        aria-expanded={!isLaneCollapsed}
                        data-testid={`board-swimlane-toggle-${lane.key}`}
                        onClick={() => toggleSwimlaneCollapsed(lane.key)}
                        className="inline-flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-xs font-semibold text-foreground transition-colors hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
                      >
                        <svg
                          viewBox="0 0 16 16"
                          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${isLaneCollapsed ? '' : 'rotate-90'}`}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          aria-hidden="true"
                        >
                          <path d="M6 3.5L10.5 8L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        <span className={`size-2 shrink-0 rounded-full ${laneDotClass}`} aria-hidden="true" />
                        <span className="truncate">{lane.label}</span>
                        <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                          {String(lane.tasks.length)}
                        </Badge>
                      </button>
                    </header>

                    {!isLaneCollapsed && (
                      <div className="flex flex-nowrap gap-3 overflow-x-auto p-2.5 max-md:snap-x max-md:snap-mandatory">
                        {effectiveBoardGroupBy === 'status'
                          ? laneVisibleStatusBuckets.map((bucket) => {
                              const items = bucket.tasks;
                              const cellKey = `${lane.key}::${bucket.key}`;
                              const isOver = overBucketKey === cellKey;
                              const isCustom = bucket.kind === 'custom';
                              const status = isCustom ? bucket.column.taskStatus : bucket.status;
                              const title = isCustom ? bucket.column.name : tt(`status.${bucket.status}`);
                              const dotClass = isCustom
                                ? COLUMN_COLOR_DOT_CLASS[bucket.column.color]
                                : COLUMN_DOT_CLASS[bucket.status];
                              const quickAddStatus: BoardColumnStatus | null = status === 'cancelled' ? null : status;
                              const quickAddColumnId = isCustom ? bucket.column.id : undefined;

                              return (
                                <section
                                  key={cellKey}
                                  aria-label={`${lane.label} - ${title}`}
                                  data-testid="project-column"
                                  data-column-id={isCustom ? bucket.column.id : undefined}
                                  data-status={status}
                                  data-collapsed="false"
                                  data-drop-over={isOver ? 'true' : undefined}
                                  onDragEnter={(e) => {
                                    if (canEdit) e.preventDefault();
                                  }}
                                  onDragOver={(e) => {
                                    if (!canEdit) return;
                                    e.preventDefault();
                                    setOverBucketKey((cur) => (cur === cellKey ? cur : cellKey));
                                    setDropTarget((cur) => (cur ? null : cur));
                                  }}
                                  onDragLeave={(e) => {
                                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                                      setOverBucketKey((cur) => (cur === cellKey ? null : cur));
                                    }
                                  }}
                                  onDrop={(e) =>
                                    handleDropOnSwimlaneStatusBucket(e, bucket, lane.key, lane.seedPatch, lane.readOnly)
                                  }
                                  className={`project-board-column flex min-w-0 flex-col rounded-xl border bg-muted/35 ${
                                    isCompact ? 'p-2.5 md:p-2' : 'p-2.5'
                                  } transition-colors max-md:w-[82vw] max-md:max-w-[310px] max-md:shrink-0 max-md:snap-start md:w-72 md:shrink-0 ${
                                    isOver ? 'border-primary bg-primary/8 ring-2 ring-primary/40 shadow-xs' : 'border-border'
                                  }`}
                                >
                                  <header className={`${isCompact ? 'mb-2 md:mb-1.5' : 'mb-2'} flex items-center justify-between gap-1.5 px-1`}>
                                    <div className="flex min-w-0 items-center gap-2">
                                      <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                                      <h3 className="truncate text-xs font-semibold text-foreground">{title}</h3>
                                    </div>
                                    <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                                      {items.length}
                                    </Badge>
                                  </header>
                                  <ul className={isCompact ? 'space-y-2 md:space-y-1.5' : 'space-y-2'} aria-label={title}>
                                    {items.length === 0 ? (
                                      <li className="rounded-lg border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground">
                                        {t('board.emptyColumn')}
                                      </li>
                                    ) : (
                                      items.map((task) => (
                                        <TaskBoardCard
                                          key={task.id}
                                          slug={slug}
                                          projectId={projectId}
                                          task={task}
                                          seats={seats}
                                          milestones={milestones}
                                          customColumns={customColumns}
                                          customFields={activeCustomFields}
                                          displayPrefs={displayPrefs}
                                          canEdit={canEdit}
                                          includeCancelled={includeCancelled}
                                          pointsEnabled={pointsEnabled}
                                          cyclesEnabled={cyclesEnabled}
                                          githubEnabled={githubEnabled}
                                          cycleName={task.cycleId ? cycleNamesById?.get(task.cycleId) : undefined}
                                          parentTitle={task.parentTaskId ? taskTitleById.get(task.parentTaskId) : undefined}
                                          dragging={draggingId === task.id}
                                          dropEdge={null}
                                          selected={selectedSet.has(task.id)}
                                          kbdActive={activeTaskId === task.id}
                                          onToggleSelect={
                                            onToggleTaskSelect
                                              ? (shiftKey) =>
                                                  onToggleTaskSelect(task.id, { shiftKey, orderedIds: orderedBoardIds })
                                              : undefined
                                          }
                                          canMoveUp={false}
                                          canMoveDown={false}
                                          isSecondInColumn={false}
                                          isSecondToLastInColumn={false}
                                          customSortActive={customSortActive}
                                          showReorder={false}
                                          onDragStart={() => setDraggingId(task.id)}
                                          onDragEnd={clearDrag}
                                          onDragOverCard={() => undefined}
                                          onDropOnCard={() => undefined}
                                          onMoveUp={() => undefined}
                                          onMoveDown={() => undefined}
                                          onMoveStatus={(taskId, nextStatus) => requestMoveStatus(taskId, nextStatus)}
                                          onMoveColumn={onMoveColumn ? (taskId, col) => requestMoveColumn(taskId, col) : undefined}
                                          onSetTaskPoints={onSetTaskPoints}
                                          onTitleSaved={onTitleSaved}
                                          onQuickVy={onQuickVyTask}
                                          onEdit={onEditTask}
                                          onRemove={setConfirmRemove}
                                        />
                                      ))
                                    )}
                                  </ul>
                                  {canEdit && quickAddStatus && !lane.readOnly && (
                                    <div className="mt-2 pt-1">
                                      <QuickAddTask
                                        slug={slug}
                                        projectId={projectId}
                                        status={quickAddStatus}
                                        columnId={quickAddColumnId}
                                        seedPatch={{ ...lane.seedPatch, status: quickAddStatus }}
                                        quickAddTestId={`quick-add-${lane.key}-${bucket.key}`}
                                        seats={seats}
                                        labels={labels}
                                        milestones={milestones}
                                        issueTemplates={issueTemplates}
                                        busy={creatingTask}
                                        onCreate={onCreateTask}
                                      />
                                    </div>
                                  )}
                                </section>
                              );
                            })
                          : laneDynamicBuckets.map((colBucket) =>
                              renderDynamicBoardColumn(colBucket, {
                                laneKey: lane.key,
                                lanePatch: lane.seedPatch,
                                laneReadOnly: lane.readOnly,
                                compactWidth: true,
                              }),
                            )}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )
        ) : effectiveBoardGroupBy !== 'status' ? (
          dynamicBoardBuckets.length === 0 ? (
            <div
              data-testid="project-board-all-columns-empty"
              className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center"
            >
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">{t('board.allColumnsEmptyTitle')}</p>
                <p className="text-xs text-muted-foreground">{t('board.allColumnsEmptyHint')}</p>
              </div>
              {onShowEmptyCols && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onShowEmptyCols}
                  data-testid="board-show-empty-cols-btn"
                  className="min-h-11 md:min-h-8"
                >
                  {t('board.showEmptyColsBtn')}
                </Button>
              )}
            </div>
          ) : (
            <div className="min-w-0 space-y-2">
              <nav
                data-testid="board-mobile-column-pills"
                aria-label={t('board.mobileColumnJumpLabel')}
                className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 md:hidden"
              >
                {mobileNavColumns.map((col) => {
                  const isActive = effectiveMobileColKey === col.key;
                  return (
                    <button
                      key={col.key}
                      type="button"
                      data-testid={`board-mobile-column-pill-${col.key}`}
                      aria-pressed={isActive}
                      onClick={() => scrollToMobileColumn(col.key)}
                      className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                        isActive
                          ? 'border-primary/40 bg-primary/10 text-primary'
                          : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      <span className={`size-2 shrink-0 rounded-full ${col.dotClass}`} aria-hidden="true" />
                      <span>{col.title}</span>
                      <Badge variant="secondary" className="h-5 px-1.5 text-xs tabular-nums">
                        {String(col.count)}
                      </Badge>
                    </button>
                  );
                })}
              </nav>
              <div
                ref={boardScrollRef}
                onScroll={handleBoardScroll}
                data-testid="project-board"
                data-density={displayPrefs.density}
                className="max-md:flex max-md:flex-nowrap max-md:snap-x max-md:snap-mandatory max-md:overflow-x-auto max-md:gap-3 max-md:pb-2 md:flex md:flex-row md:gap-3 md:overflow-x-auto md:pb-2"
              >
                {dynamicBoardBuckets.map((colBucket) => renderDynamicBoardColumn(colBucket))}
              </div>
            </div>
          )
        ) : buckets.length === 0 ? (
          <div
            data-testid="project-board-all-columns-empty"
            className="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-4 py-10 text-center"
          >
            <div className="space-y-1">
              <p className="text-sm font-medium text-foreground">{t('board.allColumnsEmptyTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('board.allColumnsEmptyHint')}</p>
            </div>
            {onShowEmptyCols && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onShowEmptyCols}
                data-testid="board-show-empty-cols-btn"
                className="min-h-11 md:min-h-8"
              >
                {t('board.showEmptyColsBtn')}
              </Button>
            )}
          </div>
        ) : (
        <div className="min-w-0 space-y-2">
          <nav
            data-testid="board-mobile-column-pills"
            aria-label={t('board.mobileColumnJumpLabel')}
            className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 md:hidden"
          >
            {buckets.map((bucket) => {
              const isCustom = bucket.kind === 'custom';
              const title = isCustom ? bucket.column.name : tt(`status.${bucket.status}`);
              const dotClass = isCustom ? COLUMN_COLOR_DOT_CLASS[bucket.column.color] : COLUMN_DOT_CLASS[bucket.status];
              const isActive = effectiveMobileColKey === bucket.key;
              return (
                <button
                  key={bucket.key}
                  type="button"
                  data-testid={`board-mobile-column-pill-${bucket.key}`}
                  aria-pressed={isActive}
                  onClick={() => scrollToMobileColumn(bucket.key)}
                  className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                    isActive
                      ? 'border-primary/40 bg-primary/10 text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                  <span>{title}</span>
                  <Badge variant="secondary" className="h-5 px-1.5 text-xs tabular-nums">
                    {String(bucket.tasks.length)}
                  </Badge>
                </button>
              );
            })}
          </nav>
          <div
            ref={boardScrollRef}
            onScroll={handleBoardScroll}
            data-testid="project-board"
            data-density={displayPrefs.density}
            className={
              hasCustomColumns || hasCollapsedColumns
                ? 'max-md:flex max-md:flex-nowrap max-md:snap-x max-md:snap-mandatory max-md:overflow-x-auto max-md:gap-3 max-md:pb-2 md:flex md:flex-row md:gap-3 md:overflow-x-auto md:pb-2'
                : `max-md:flex max-md:flex-nowrap max-md:snap-x max-md:snap-mandatory max-md:overflow-x-auto max-md:gap-3 max-md:pb-2 md:grid md:grid-cols-2 md:gap-3 lg:grid-cols-3 ${buckets.length === 6 ? '2xl:grid-cols-6' : '2xl:grid-cols-5'}`
            }
          >
          {buckets.map((bucket) => {
            const items = bucket.tasks;
            const isOver = overBucketKey === bucket.key;
            const isCustom = bucket.kind === 'custom';
            const status = isCustom ? bucket.column.taskStatus : bucket.status;
            const title = isCustom ? bucket.column.name : tt(`status.${bucket.status}`);
            const dotClass = isCustom ? COLUMN_COLOR_DOT_CLASS[bucket.column.color] : COLUMN_DOT_CLASS[bucket.status];
            const wipLimit = isCustom ? bucket.column.wipLimit : null;
            const overWip = wipLimit !== null && items.length > wipLimit;
            const quickAddStatus: BoardColumnStatus | null = status === 'cancelled' ? null : status;
            const quickAddColumnId = isCustom ? bucket.column.id : undefined;
            const isCollapsed = collapsedColKeys.includes(bucket.key);

            return (
              <section
                key={bucket.key}
                ref={(el) => {
                  columnRefs.current[bucket.key] = el;
                }}
                aria-label={t('board.columnLabel', { status: title })}
                data-testid="project-column"
                data-column-id={isCustom ? bucket.column.id : undefined}
                data-status={status}
                data-collapsed={isCollapsed ? 'true' : 'false'}
                data-drop-over={isOver ? 'true' : undefined}
                onDragEnter={(e) => {
                  if (canEdit) e.preventDefault();
                }}
                onDragOver={(e) => {
                  if (!canEdit) return;
                  e.preventDefault();
                  setOverBucketKey((cur) => (cur === bucket.key ? cur : bucket.key));
                  setDropTarget((cur) => (cur ? null : cur));
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setOverBucketKey((cur) => (cur === bucket.key ? null : cur));
                  }
                }}
                onDrop={(e) => handleDropOnBucket(e, bucket)}
                className={`project-board-column flex min-w-0 flex-col rounded-xl border bg-muted/35 transition-colors max-md:w-[85vw] max-md:max-w-[320px] max-md:shrink-0 max-md:snap-start ${
                  isCollapsed
                    ? 'p-1.5 md:w-12 md:shrink-0 md:items-center md:py-2.5'
                    : hasCustomColumns
                      ? `${isCompact ? 'p-2.5 md:p-2' : 'p-2.5'} md:w-80 md:shrink-0`
                      : hasCollapsedColumns
                        ? `${isCompact ? 'p-2.5 md:p-2' : 'p-2.5'} md:min-w-64 md:flex-1`
                        : isCompact
                          ? 'p-2.5 md:p-2'
                          : 'p-2.5'
                } ${
                  isOver
                    ? 'border-primary bg-primary/8 ring-2 ring-primary/40 shadow-xs'
                    : overWip
                      ? 'border-warning/60'
                      : 'border-border'
                }`}
              >
                {isCollapsed ? (
                  <div className="flex items-center justify-between gap-2 md:flex-col md:justify-start md:gap-2.5">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-expanded={false}
                            aria-label={t('board.expandColumn', { status: title })}
                            data-testid={`column-collapse-toggle-${bucket.key}`}
                            onClick={() => toggleColumnCollapsed(bucket.key)}
                            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                          />
                        }
                      >
                        <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                          <path d="M6 3.5L10.5 8L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </TooltipTrigger>
                      <TooltipContent>{t('board.expandColumn', { status: title })}</TooltipContent>
                    </Tooltip>
                    <div className="flex min-w-0 items-center gap-2 md:flex-col">
                      <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                      <Badge
                        variant={overWip ? 'warning' : 'outline'}
                        data-testid={wipLimit !== null ? (overWip ? 'column-wip-exceeded' : 'column-wip-count') : undefined}
                        aria-label={
                          wipLimit !== null
                            ? overWip
                              ? t('board.wipExceededLabel', { count: String(items.length), limit: String(wipLimit) })
                              : t('board.wipCountLabel', { count: String(items.length), limit: String(wipLimit) })
                            : undefined
                        }
                        className="h-5 shrink-0 px-1.5 text-xs tabular-nums"
                      >
                        {wipLimit !== null ? `${items.length}/${wipLimit}` : items.length}
                      </Badge>
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <h2 className="truncate text-xs font-semibold text-foreground md:[writing-mode:vertical-rl] md:rotate-180 md:py-1" />
                          }
                        >
                          {title}
                        </TooltipTrigger>
                        <TooltipContent>{isCustom ? `${title} · ${tt(`status.${status}`)}` : title}</TooltipContent>
                      </Tooltip>
                    </div>
                  </div>
                ) : (
                <>
                <header className={`${isCompact ? 'mb-2.5 md:mb-1.5' : 'mb-2.5'} flex items-center justify-between gap-1.5 px-1`}>
                  <div className="flex min-w-0 items-center gap-2">
                    <span className={`size-2 shrink-0 rounded-full ${dotClass}`} aria-hidden="true" />
                    <Tooltip>
                      <TooltipTrigger render={<h2 className="truncate text-xs font-semibold text-foreground" />}>
                        {title}
                      </TooltipTrigger>
                      <TooltipContent>{isCustom ? `${title} · ${tt(`status.${status}`)}` : title}</TooltipContent>
                    </Tooltip>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {wipLimit !== null ? (
                      <Badge
                        variant={overWip ? 'warning' : 'outline'}
                        data-testid={overWip ? 'column-wip-exceeded' : 'column-wip-count'}
                        aria-label={
                          overWip
                            ? t('board.wipExceededLabel', { count: String(items.length), limit: String(wipLimit) })
                            : t('board.wipCountLabel', { count: String(items.length), limit: String(wipLimit) })
                        }
                        className="h-5 shrink-0 px-1.5 text-xs tabular-nums"
                      >
                        {overWip
                          ? t('board.wipExceededText', { count: String(items.length), limit: String(wipLimit) })
                          : t('board.wipBadge', { count: String(items.length), limit: String(wipLimit) })}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                        {items.length}
                      </Badge>
                    )}
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <button
                            type="button"
                            aria-expanded={true}
                            aria-label={t('board.collapseColumn', { status: title })}
                            data-testid={`column-collapse-toggle-${bucket.key}`}
                            onClick={() => toggleColumnCollapsed(bucket.key)}
                            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6 md:min-h-0 md:min-w-0"
                          />
                        }
                      >
                        <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                          <path d="M10 3.5L5.5 8L10 12.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </TooltipTrigger>
                      <TooltipContent>{t('board.collapseColumn', { status: title })}</TooltipContent>
                    </Tooltip>
                  </div>
                </header>

                <ul className={isCompact ? 'space-y-2 md:space-y-1.5' : 'space-y-2'} aria-label={title}>
                  {items.length === 0 ? (
                    <li className="rounded-lg border border-dashed border-border/70 px-3 py-5 text-center text-xs text-muted-foreground">
                      {t('board.emptyColumn')}
                    </li>
                  ) : (
                    items.map((task, idx) => {
                      const prev = idx > 0 ? items[idx - 1] : undefined;
                      const next = idx < items.length - 1 ? items[idx + 1] : undefined;
                      return (
                        <TaskBoardCard
                          key={task.id}
                          slug={slug}
                          projectId={projectId}
                          task={task}
                          seats={seats}
                          milestones={milestones}
                          customColumns={customColumns}
                          customFields={activeCustomFields}
                          displayPrefs={displayPrefs}
                          canEdit={canEdit}
                          includeCancelled={includeCancelled}
                          pointsEnabled={pointsEnabled}
                          cyclesEnabled={cyclesEnabled}
                          githubEnabled={githubEnabled}
                          cycleName={task.cycleId ? cycleNamesById?.get(task.cycleId) : undefined}
                          parentTitle={task.parentTaskId ? taskTitleById.get(task.parentTaskId) : undefined}
                          dragging={draggingId === task.id}
                          dropEdge={dropTarget?.anchorId === task.id ? dropTarget.place : null}
                          selected={selectedSet.has(task.id)}
                          kbdActive={activeTaskId === task.id}
                          onToggleSelect={
                            onToggleTaskSelect
                              ? (shiftKey) =>
                                  onToggleTaskSelect(task.id, { shiftKey, orderedIds: orderedBoardIds })
                              : undefined
                          }
                          canMoveUp={
                            !customSortActive &&
                            prev !== undefined &&
                            !isPendingCreateTask(task.id) &&
                            !isPendingCreateTask(prev.id)
                          }
                          canMoveDown={
                            !customSortActive &&
                            next !== undefined &&
                            !isPendingCreateTask(task.id) &&
                            !isPendingCreateTask(next.id)
                          }
                          isSecondInColumn={idx === 1}
                          isSecondToLastInColumn={idx === items.length - 2}
                          customSortActive={customSortActive}
                          showReorder={showReorder}
                          onDragStart={() => setDraggingId(task.id)}
                          onDragEnd={clearDrag}
                          onDragOverCard={(e) => handleDragOverCard(e, task, idx, bucket)}
                          onDropOnCard={(e) => handleDropOnCard(e, task, idx, bucket)}
                          onMoveUp={() => {
                            if (
                              !customSortActive &&
                              onReorderTask &&
                              prev &&
                              !isPendingCreateTask(task.id) &&
                              !isPendingCreateTask(prev.id)
                            ) {
                              onReorderTask(task.id, { place: 'before', anchorId: prev.id });
                            }
                          }}
                          onMoveDown={() => {
                            if (
                              !customSortActive &&
                              onReorderTask &&
                              next &&
                              !isPendingCreateTask(task.id) &&
                              !isPendingCreateTask(next.id)
                            ) {
                              onReorderTask(task.id, { place: 'after', anchorId: next.id });
                            }
                          }}
                          onMoveStatus={(taskId, nextStatus) => requestMoveStatus(taskId, nextStatus)}
                          onMoveColumn={onMoveColumn ? (taskId, col) => requestMoveColumn(taskId, col) : undefined}
                          onSetTaskPoints={onSetTaskPoints}
                          onTitleSaved={onTitleSaved}
                          onQuickVy={onQuickVyTask}
                          onEdit={onEditTask}
                          onRemove={setConfirmRemove}
                        />
                      );
                    })
                  )}
                </ul>

                {canEdit && quickAddStatus && (
                  <div className="mt-2 pt-1">
                    <QuickAddTask
                      slug={slug}
                      projectId={projectId}
                      status={quickAddStatus}
                      columnId={quickAddColumnId}
                      seats={seats}
                      labels={labels}
                      milestones={milestones}
                      issueTemplates={issueTemplates}
                      busy={creatingTask}
                      onCreate={onCreateTask}
                    />
                  </div>
                )}
                </>
                )}
              </section>
            );
          })}
          </div>
        </div>
        )
      ) : (
        <div className="space-y-3" data-testid="project-list" data-density={displayPrefs.density}>
          {hasAnyHierarchy && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <InlinePopoverSelect<SubIssueListMode>
                ariaLabel={t('softwareMeta.subIssues.listModeLabel')}
                value={subIssueListMode}
                onValueChange={setSubIssueListMode}
                align="end"
                triggerTestId="list-sub-issues-mode-select"
                popoverTestId="list-sub-issues-mode-popover"
                optionTestIdPrefix="list-sub-issues-mode-option-"
                triggerClassName="min-w-48"
                popoverClassName="w-52"
                options={[
                  { value: 'grouped', label: t('softwareMeta.subIssues.listModeGrouped') },
                  { value: 'all', label: t('softwareMeta.subIssues.listModeAll') },
                  { value: 'hide', label: t('softwareMeta.subIssues.listModeHide') },
                ]}
              />
            </div>
          )}

          {canEdit && (displayPrefs.groupBy === 'none' || displayListRows.length === 0) && (
            <div className="rounded-xl border border-border bg-muted/35 p-2">
              <QuickAddTask
                slug={slug}
                projectId={projectId}
                status="todo"
                seats={seats}
                labels={labels}
                milestones={milestones}
                issueTemplates={issueTemplates}
                busy={creatingTask}
                onCreate={onCreateTask}
              />
            </div>
          )}

          {displayListRows.length === 0 ? (
            <Empty title={t('detail.emptyBoard')} hint={t('detail.emptyBoardHint')} />
          ) : displayPrefs.groupBy === 'none' ? (
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              {displayPrefs.properties.customFields && activeCustomFields.length > 0 && (
                <div
                  className="hidden flex-wrap items-center gap-3 border-b border-border bg-muted/30 px-3.5 py-2 text-xs font-medium text-muted-foreground sm:flex"
                  data-testid="list-custom-fields-header"
                >
                  {activeCustomFields.map((cf) => (
                    <span key={cf.id} className="truncate" data-testid={`list-custom-field-col-${cf.id}`}>
                      {cf.name}
                    </span>
                  ))}
                </div>
              )}
              <ul className="divide-y divide-border">
                {displayListRows.map(({ task, isChildRow }, idx) =>
                  renderListRow(task, isChildRow, listReorderPeers[idx]),
                )}
              </ul>
            </div>
          ) : (
            <div className="space-y-3">
              {displayPrefs.properties.customFields && activeCustomFields.length > 0 && (
                <div
                  className="hidden flex-wrap items-center gap-3 rounded-xl border border-border bg-muted/30 px-3.5 py-2 text-xs font-medium text-muted-foreground sm:flex"
                  data-testid="list-custom-fields-header"
                >
                  {activeCustomFields.map((cf) => (
                    <span key={cf.id} className="truncate" data-testid={`list-custom-field-col-${cf.id}`}>
                      {cf.name}
                    </span>
                  ))}
                </div>
              )}
              {listGroups.map((group) => {
                const isGroupCollapsed = collapsedListGroupKeys.includes(group.key);
                const groupRows = arrangeListTasksByHierarchy(group.tasks, effectiveSubIssueListMode);
                const groupPeers = computeListReorderPeers(groupRows, effectiveSubIssueListMode);
                const canQuickAddGroup =
                  canEdit && !group.readOnly && !(displayPrefs.groupBy === 'status' && group.key === 'cancelled');

                return (
                  <section
                    key={group.key}
                    data-testid={`list-group-${group.key}`}
                    data-collapsed={isGroupCollapsed ? 'true' : 'false'}
                    aria-label={group.label}
                    className="overflow-hidden rounded-xl border border-border bg-card"
                  >
                    <header className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-3 py-1.5">
                      <button
                        type="button"
                        aria-expanded={!isGroupCollapsed}
                        data-testid={`list-group-toggle-${group.key}`}
                        onClick={() => toggleListGroupCollapsed(group.key)}
                        className="inline-flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-1 text-left text-xs font-semibold text-foreground transition-colors hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                      >
                        <svg
                          viewBox="0 0 16 16"
                          className={`size-3.5 shrink-0 text-muted-foreground transition-transform ${isGroupCollapsed ? '' : 'rotate-90'}`}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          aria-hidden="true"
                        >
                          <path d="M6 3.5L10.5 8L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                        {group.dotClass && (
                          <span className={`size-2 shrink-0 rounded-full ${group.dotClass}`} aria-hidden="true" />
                        )}
                        <span className="truncate">{group.label}</span>
                        <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                          {String(group.tasks.length)}
                        </Badge>
                      </button>
                    </header>

                    {!isGroupCollapsed && (
                      <>
                        {groupRows.length > 0 && (
                          <ul className="divide-y divide-border" aria-label={group.label}>
                            {groupRows.map(({ task, isChildRow }, idx) =>
                              renderListRow(task, isChildRow, groupPeers[idx]),
                            )}
                          </ul>
                        )}
                        {canQuickAddGroup && (
                          <div className="border-t border-border/60 bg-muted/20 p-2">
                            <QuickAddTask
                              slug={slug}
                              projectId={projectId}
                              status={group.seedPatch.status ?? 'todo'}
                              seedPatch={group.seedPatch}
                              quickAddTestId={`list-group-quick-add-${group.key}`}
                              seats={seats}
                              labels={labels}
                              milestones={milestones}
                              issueTemplates={issueTemplates}
                              busy={creatingTask}
                              onCreate={onCreateTask}
                            />
                          </div>
                        )}
                      </>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
