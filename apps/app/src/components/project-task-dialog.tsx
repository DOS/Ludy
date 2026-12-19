// SPDX-License-Identifier: AGPL-3.0-only
// Modals for Projects screens: project creation, settings & team management, attaching existing tasks, and editing tasks (#2591).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_CYCLE_DURATION_WEEKS_MAX,
  PROJECT_CYCLE_DURATION_WEEKS_MIN,
  PROJECT_TASK_ESTIMATE_MAX_MINUTES,
  PROJECT_TASK_ESTIMATE_MIN_MINUTES,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_STORY_POINTS_MAX,
  PROJECT_TASK_STORY_POINTS_MIN,
  TASK_CHECKLIST_STEPS_MAX,
  TASK_CHECKLIST_STEP_MAX,
  serializeTaskChecklist,
  type ProjectBillingMode,
  type ProjectBoard,
  type ProjectBudgetCurrency,
  type ProjectCandidateTask,
  type ProjectCustomField,
  type ProjectCycle,
  type ProjectDetail,
  type ProjectGoalAlignmentBadge,
  type ProjectLabel,
  type ProjectMetaField,
  type ProjectMetaFieldValue,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectStatus,
  type ProjectTaskCard,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
  type ProjectTaskRecurrenceView,
  type ProjectUpdateInput,
  type ProjectVisibility,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { VisibilityIcon } from '@ludy/ui/components/visibility-icon';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { FormDialog } from './form-dialog.tsx';
import { FormPanel } from './form-panel.tsx';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { ProjectDependencies } from './project-dependencies.tsx';
import {
  ProjectCustomFieldTypedControl,
  ProjectTaskVyFillSuggestionsBar,
  draftFromTaskCustomFieldValue,
  draftToCustomFieldWriteValue,
  draftsEqualForField,
  emptyCustomFieldInputDraft,
  validateCustomFieldDraft,
  type CustomFieldInputDraft,
} from './project-custom-fields-dialog.tsx';
import { ProjectTaskLabelsSelector } from './project-labels-dialog.tsx';
import { ProjectSubIssuesSection } from './project-sub-issues.tsx';
import { ProjectTaskAttachmentsSection } from './project-task-attachments.tsx';
import {
  ProjectBudgetFields,
  isValidBudgetAmountInput,
  isValidBudgetCostRateInput,
  isValidBudgetHoursInput,
  type ProjectBudgetDraft,
} from './projects/project-budget-card.tsx';
import { TaskChecklistEditor, hasBlankChecklistStep, isTaskStaleRevision, normalizeChecklistSteps, taskRevisionPrecondition } from './task-checklist.tsx';
import { ProjectTaskGithubLinks } from './project-task-github-links.tsx';
import { ProjectTaskVyAssistPanel } from './project-task-vy-assist-panel.tsx';
import { TaskTimeTrackingPanel } from './project-time-panel.tsx';
import { TaskRecurrenceControl } from './task-recurrence-control.tsx';
import { ErrorText, FieldError, RowsSkeleton, fieldControl, fieldErrorId, fieldHintId } from './ui.tsx';
import { ProjectMetaFieldTypedControl } from './projects/project-meta-fields-dialog.tsx';
import { ProjectHrOkrField } from './projects/project-hr-okr-field.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { taskDueDay, taskDueFromDay } from '../lib/agents.ts';
import * as apiModule from '../lib/api.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import { useMessengerAppEnabled } from '../lib/cross-app-modules.ts';
import { messengerObjectThreadPath } from '../lib/messenger.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import {
  draftFromProjectMetaFieldValue,
  draftToMetaFieldWriteValue,
  emptyMetaFieldInputDraft,
  metaFieldDraftsEqual,
  validateMetaFieldDraft,
  type MetaFieldDraftErrorKind,
  type MetaFieldInputDraft,
} from '../lib/project-meta-fields.ts';
import {
  captureCurrentOrg,
  isSameOrgContext as isSameProjectOrgContext,
} from '../lib/project-optimistic.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import {
  PROJECT_CYCLE_SUMMARY_QUERY_PREFIX,
  PROJECT_STATUSES,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  PROJECT_WEEKLY_STATUS_QUERY_PREFIX,
  projectStatusVariant,
  stringArraysEqual,
  taskStatusVariant,
} from '../lib/projects.ts';
import { taskTitleHidden, taskTitleText } from '../lib/task-title.ts';
import { toast } from '../lib/toast.ts';
import { ProjectIssueTriageCard, type ProjectIssueTriageApplySelection } from './project-issue-triage-card.tsx';
import { ProjectTaskLinkedThreadsSection } from './projects/project-comms-workspace.tsx';

export const refreshProjectQueries = async () => {
  const hrOkrTreeKey =
    typeof (orpc as { hr?: { okr?: { tree?: { key?: () => unknown[] } } } }).hr?.okr?.tree?.key === 'function'
      ? orpc.hr.okr.tree.key()
      : null;
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
    ...(hrOkrTreeKey ? [queryClient.invalidateQueries({ queryKey: hrOkrTreeKey })] : []),
    queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX }),
    queryClient.invalidateQueries({ queryKey: PROJECT_CYCLE_SUMMARY_QUERY_PREFIX }),
  ]);
};

export function seatOptionLabel(
  seat: ProjectSeat,
  aiSuffix: string,
  openSuffix: string,
): string {
  if (seat.holder?.type === 'agent') {
    const who = seat.holder.name?.trim() || aiSuffix;
    return `${seat.title} (${who})`;
  }
  if (seat.holder?.type === 'user') {
    const who = seat.holder.displayName?.trim() || seat.holder.email?.trim() || '';
    return who ? `${seat.title} (${who})` : seat.title;
  }
  return `${seat.title} ${openSuffix}`;
}

export function memberLabel(m: { displayName: string | null; email: string | null; userId: string }): string {
  return m.displayName?.trim() || m.email?.trim() || m.userId.slice(0, 8);
}

export function ProjectVisibilityField({
  id,
  value,
  onChange,
  disabled = false,
}: {
  id: string;
  value: ProjectVisibility;
  onChange: (next: ProjectVisibility) => void;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const isPrivate = value === 'private';

  return (
    <div className="space-y-2">
      <div className="space-y-1.5">
        <Label htmlFor={id}>{t('visibility.label')}</Label>
        <NativeSelect
          id={id}
          className="w-full [&>select]:min-h-11"
          disabled={disabled}
          value={value}
          onChange={(e) => onChange(e.target.value as ProjectVisibility)}
          data-testid="project-visibility-select"
        >
          <NativeSelectOption value="org">{t('visibility.org')}</NativeSelectOption>
          <NativeSelectOption value="private">{t('visibility.private')}</NativeSelectOption>
        </NativeSelect>
      </div>
      <Alert
        className={isPrivate ? 'border-border bg-muted/40' : 'border-primary/25 bg-primary/5'}
        data-testid="project-visibility-notice"
        data-visibility={value}
      >
        {isPrivate ? (
          <VisibilityIcon shared={false} className="text-foreground" />
        ) : (
          <NavIcon name="info" className="text-primary" />
        )}
        <AlertDescription className="text-xs leading-relaxed text-foreground">
          {isPrivate ? t('privateVisibilityNotice') : t('visibilityNotice')}
        </AlertDescription>
      </Alert>
    </div>
  );
}

export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreated,
  orgSlug,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (projectId: string) => void;
  orgSlug?: string | undefined;
}) {
  if (!open) return null;
  return <CreateProjectFormDialog orgSlug={orgSlug} onOpenChange={onOpenChange} onCreated={onCreated} />;
}

function CreateProjectFormDialog({
  orgSlug,
  onOpenChange,
  onCreated,
}: {
  orgSlug?: string | undefined;
  onOpenChange: (open: boolean) => void;
  onCreated: (projectId: string) => void;
}) {
  const t = useTranslations('projects');
  const resolvedSlug = orgSlug ?? captureCurrentOrg() ?? '';
  const activeSlugRef = useRef(resolvedSlug);
  activeSlugRef.current = resolvedSlug;
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<ProjectVisibility>('org');
  const [hrOkrObjectiveId, setHrOkrObjectiveId] = useState('');
  const [hrOkrKeyResultId, setHrOkrKeyResultId] = useState('');
  const [nameError, setNameError] = useState(false);
  const [idemKey] = useState(() => crypto.randomUUID());

  const create = useMutation(orpc.projects.create.mutationOptions());
  const nameField = fieldControl('create-project-name', { error: nameError });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setNameError(true);
      return;
    }
    const trimmedDesc = description.trim();
    const originOrg = resolvedSlug;
    const originLiveOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    create.mutate(
      {
        name: trimmedName,
        ...(trimmedDesc ? { description: trimmedDesc } : {}),
        visibility,
        ...(hrOkrObjectiveId ? { hrOkrObjectiveId } : {}),
        ...(hrOkrObjectiveId && hrOkrKeyResultId ? { hrOkrKeyResultId } : {}),
        idempotencyKey: idemKey,
      },
      {
        onSuccess: (res) => {
          if (
            getCacheEpoch(queryClient) !== originEpoch ||
            !isSameProjectOrgContext(originLiveOrg) ||
            (originOrg !== '' && !isSameOrgContext(originOrg, activeSlugRef))
          ) {
            return;
          }
          refreshProjectQueries();
          onOpenChange(false);
          onCreated(res.projectId);
        },
      },
    );
  };

  return (
    <FormDialog
      testId="create-project-dialog"
      title={t('createTitle')}
      description={t('createSubtitle')}
      busy={create.isPending}
      dirty={
        name.trim() !== '' ||
        description.trim() !== '' ||
        visibility !== 'org' ||
        hrOkrObjectiveId !== '' ||
        hrOkrKeyResultId !== ''
      }
      submitLabel={t('createSubmit')}
      onClose={() => onOpenChange(false)}
      onSubmit={submit}
    >
      <ProjectVisibilityField id="create-project-visibility" value={visibility} onChange={setVisibility} />
      <div className="space-y-1.5">
        <Label htmlFor={nameField.id}>{t('modals.createNameLabel')}</Label>
        <Input
          {...nameField}
          autoFocus
          required
          maxLength={200}
          placeholder={t('modals.createNamePlaceholder')}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError && e.target.value.trim()) setNameError(false);
          }}
        />
        <FieldError id={nameField.id}>{nameError ? t('errors.nameRequired') : null}</FieldError>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor="create-project-desc">{t('modals.createDescLabel')}</Label>
        <Textarea
          id="create-project-desc"
          rows={3}
          maxLength={2000}
          placeholder={t('modals.createDescPlaceholder')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <ProjectHrOkrField
        idPrefix="create-project"
        orgSlug={resolvedSlug}
        objectiveId={hrOkrObjectiveId}
        keyResultId={hrOkrKeyResultId}
        disabled={create.isPending}
        testIdPrefix="create-project-hr-okr"
        onChange={({ objectiveId, keyResultId }) => {
          setHrOkrObjectiveId(objectiveId);
          setHrOkrKeyResultId(keyResultId);
        }}
      />
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
    </FormDialog>
  );
}

export function AttachTaskDialog({
  open,
  onOpenChange,
  projectId,
  disabled,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  disabled: boolean;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const tc = useTranslations('common');
  const f = useFormat();
  const [search, setSearch] = useState('');
  const [addedIds, setAddedIds] = useState<string[]>([]);

  const candidates = useQuery({
    ...orpc.projects.unassignedTasks.queryOptions({ input: {} }),
    enabled: open,
  });

  const addTask = useMutation(
    orpc.projects.addTask.mutationOptions({
      onSuccess: (_res, vars) => {
        setAddedIds((prev) => (prev.includes(vars.taskId) ? prev : [...prev, vars.taskId]));
        refreshProjectQueries();
      },
    }),
  );

  useEffect(() => {
    if (open) {
      setSearch('');
      setAddedIds([]);
      addTask.reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const query = search.trim().toLowerCase();
  const visible = (candidates.data ?? []).filter((task: ProjectCandidateTask) =>
    !query ? true : task.title.toLowerCase().includes(query),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="attach-task-dialog">
        <DialogHeader>
          <DialogTitle>{t('modals.attachTitle')}</DialogTitle>
          <DialogDescription>{t('modals.attachSubtitle')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Input
            type="search"
            autoFocus
            placeholder={t('modals.attachSearch')}
            aria-label={t('modals.attachSearch')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {addTask.error && <ErrorText>{errorMessage(addTask.error)}</ErrorText>}
          {candidates.isPending ? (
            <RowsSkeleton rows={3} />
          ) : candidates.error ? (
            <ErrorText>{errorMessage(candidates.error)}</ErrorText>
          ) : visible.length === 0 ? (
            <p className="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
              {t('modals.attachEmpty')}
            </p>
          ) : (
            <ul className="max-h-72 divide-y overflow-y-auto rounded-lg border">
              {visible.map((task) => {
                const isAdded = addedIds.includes(task.id);
                const busy = addTask.isPending && addTask.variables?.taskId === task.id;
                return (
                  <li key={task.id} className="flex items-center justify-between gap-3 px-3 py-2.5">
                    <div className="min-w-0 space-y-1">
                      <p className="truncate text-sm font-medium text-foreground">{taskTitleText(task)}</p>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={taskStatusVariant(task.status)}>{tt(`status.${task.status}`)}</Badge>
                        {task.due && <span>{f.date(task.due)}</span>}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      variant={isAdded ? 'secondary' : 'outline'}
                      disabled={disabled || isAdded || addTask.isPending}
                      loading={busy}
                      onClick={() =>
                        addTask.mutate({
                          projectId,
                          taskId: task.id,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {isAdded ? (
                        <>
                          <ProjectIcon name="check" />
                          {t('modals.attachAdded')}
                        </>
                      ) : (
                        t('modals.attachAdd')
                      )}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>{tc('close')}</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function EditProjectTaskDialog({
  slug,
  projectId,
  canWrite = true,
  task,
  projectTasks,
  seats,
  cyclesEnabled = false,
  pointsEnabled = false,
  githubEnabled = false,
  cycles = [],
  labels = [],
  milestones = [],
  customFields = [],
  goalsEnabled = false,
  projectGoals = [],
  initialSection,
  open,
  onOpenChange,
}: {
  slug: string;
  projectId: string;
  canWrite?: boolean;
  task: ProjectTaskCard | null;
  projectTasks?: readonly ProjectTaskCard[] | undefined;
  seats: readonly ProjectSeat[];
  cyclesEnabled?: boolean;
  pointsEnabled?: boolean;
  githubEnabled?: boolean;
  cycles?: readonly ProjectCycle[];
  labels?: readonly ProjectLabel[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  goalsEnabled?: boolean;
  projectGoals?: readonly ProjectGoalAlignmentBadge[] | undefined;
  initialSection?: 'vy' | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open || !task) return null;
  return (
    <EditProjectTaskPanel
      key={`${task.id}-${initialSection ?? 'default'}`}
      slug={slug}
      projectId={projectId}
      canWrite={canWrite}
      task={task}
      projectTasks={projectTasks}
      seats={seats}
      cyclesEnabled={cyclesEnabled}
      pointsEnabled={pointsEnabled}
      githubEnabled={githubEnabled}
      cycles={cycles}
      labels={labels}
      milestones={milestones}
      customFields={customFields}
      goalsEnabled={goalsEnabled}
      projectGoals={projectGoals}
      initialSection={initialSection}
      onOpenChange={onOpenChange}
    />
  );
}

export function EditProjectTaskPanel({
  slug,
  projectId,
  canWrite,
  task,
  projectTasks,
  seats,
  cyclesEnabled,
  pointsEnabled,
  githubEnabled,
  cycles,
  labels = [],
  milestones = [],
  customFields = [],
  goalsEnabled = false,
  projectGoals = [],
  initialSection,
  onOpenChange,
  initialEstimateError = false,
}: {
  slug: string;
  projectId: string;
  canWrite: boolean;
  task: ProjectTaskCard;
  projectTasks?: readonly ProjectTaskCard[] | undefined;
  seats: readonly ProjectSeat[];
  cyclesEnabled: boolean;
  pointsEnabled: boolean;
  githubEnabled: boolean;
  cycles: readonly ProjectCycle[];
  labels?: readonly ProjectLabel[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  goalsEnabled?: boolean;
  projectGoals?: readonly ProjectGoalAlignmentBadge[] | undefined;
  initialSection?: 'vy' | undefined;
  onOpenChange: (open: boolean) => void;
  initialEstimateError?: boolean;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const tc = useTranslations('common');
  const rootAssignee = useRootAssigneeLabel();
  const messengerEnabled = useMessengerAppEnabled();
  const tz = browserTimeZone();
  const formId = useId();

  const initialDueOn = taskDueDay(task.due, tz);
  const initialChecklist = (task.checklist ?? []).map((s) => ({ ...s }));
  const initialLabelIds = (task.labels ?? []).map((l) => l.id);
  const initialBaseline = {
    title: task.title,
    description: task.description ?? '',
    assignee: task.assigneePositionId ?? '',
    dueOn: initialDueOn,
    checklistJson: serializeTaskChecklist(normalizeChecklistSteps(initialChecklist)),
    revision: task.revision,
    cycleId: task.cycleId ?? null,
    points: task.storyPoints ?? null,
    estimatedMinutes: task.estimatedMinutes ?? null,
    priority: (task.priority ?? 'none') as ProjectTaskPriority,
    issueType: (task.issueType ?? 'task') as ProjectTaskIssueType,
    milestoneId: task.milestoneId ?? null,
    labelIds: initialLabelIds,
  };

  const [title, setTitle] = useState(initialBaseline.title);
  const [description, setDescription] = useState(initialBaseline.description);
  const [assignee, setAssignee] = useState(initialBaseline.assignee);
  const [dueOn, setDueOn] = useState(initialBaseline.dueOn);
  const [cycleId, setCycleId] = useState(initialBaseline.cycleId ?? '');
  const [pointsText, setPointsText] = useState(initialBaseline.points === null ? '' : String(initialBaseline.points));
  const [estimateText, setEstimateText] = useState(
    initialBaseline.estimatedMinutes === null ? '' : String(initialBaseline.estimatedMinutes),
  );
  const [priority, setPriority] = useState<ProjectTaskPriority>(initialBaseline.priority);
  const [issueType, setIssueType] = useState<ProjectTaskIssueType>(initialBaseline.issueType);
  const [milestoneId, setMilestoneId] = useState(initialBaseline.milestoneId ?? '');
  const [labelIds, setLabelIds] = useState<string[]>(initialBaseline.labelIds);
  const [checklist, setChecklist] = useState<TaskChecklistStep[]>(initialChecklist);
  const [stepDraft, setStepDraft] = useState('');
  const [checklistEpoch, setChecklistEpoch] = useState(0);
  const [baseline, setBaseline] = useState(initialBaseline);
  const [titleError, setTitleError] = useState(false);
  const [stepError, setStepError] = useState(false);
  const [pointsError, setPointsError] = useState(false);
  const [estimateError, setEstimateError] = useState(initialEstimateError);
  const activeCustomFields = customFields.filter((f) => f.archivedAt === null);
  const initialCustomFieldDrafts = Object.fromEntries(
    activeCustomFields.map((f) => [
      f.id,
      draftFromTaskCustomFieldValue((task.customFields ?? []).find((v) => v.fieldId === f.id)),
    ]),
  ) as Record<string, CustomFieldInputDraft>;
  const [customFieldBaseline, setCustomFieldBaseline] = useState<Record<string, CustomFieldInputDraft>>(initialCustomFieldDrafts);
  const [customFieldDrafts, setCustomFieldDrafts] = useState<Record<string, CustomFieldInputDraft>>(initialCustomFieldDrafts);
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, 'url' | 'money' | null>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [recurrenceOverride, setRecurrenceOverride] = useState<ProjectTaskRecurrenceView | null>(null);
  const [revealed, setRevealed] = useState<{
    checklist: boolean;
    subIssues: boolean;
    attachments: boolean;
    dependencies: boolean;
    vy: boolean;
    github: boolean;
  }>(() => ({
    checklist: initialChecklist.length > 0,
    subIssues: (task.subIssueCount ?? 0) > 0 || Boolean(task.parentTaskId || task.parentProjectTaskId),
    attachments: (task.attachmentCount ?? 0) > 0,
    dependencies: (task.openBlockerCount ?? 0) + (task.blockingCount ?? 0) > 0,
    vy: initialSection === 'vy',
    github: (task.githubLinkCount ?? 0) > 0 || Boolean(task.githubReviewState || task.githubCiState),
  }));

  const activeRef = useRef(true);
  const vySectionRef = useRef<HTMLDivElement>(null);
  useEffect(
    () => () => {
      activeRef.current = false;
    },
    [],
  );

  useEffect(() => {
    if (initialSection !== 'vy') return;
    const raf = requestAnimationFrame(() => {
      const container = vySectionRef.current;
      if (!container) return;
      if (typeof container.scrollIntoView === 'function') {
        container.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      const focusable = container.querySelector<HTMLElement>('button:not(:disabled), select:not(:disabled)');
      if (focusable) {
        focusable.focus();
      } else {
        container.focus();
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [initialSection]);

  const update = useMutation(orpc.tasks.update.mutationOptions());
  const setTaskCycle = useMutation(orpc.projects.setTaskCycle.mutationOptions());
  const setTaskPoints = useMutation(orpc.projects.setTaskPoints.mutationOptions());
  const setTaskEstimate = useMutation(orpc.projects.setTaskEstimate.mutationOptions());
  const setTaskMetadata = useMutation(orpc.projects.task.setMetadata.mutationOptions());
  const setTaskCustomField = useMutation(orpc.projects.task.setCustomField.mutationOptions());

  // A tainted title that holds characters nobody can see in the field is written out beside it (#4423); the field is described by it.
  const hiddenInTitle = taskTitleHidden({ title, tainted: task.tainted });

  const inheritedGoals: ProjectGoalAlignmentBadge[] = (() => {
    if (!goalsEnabled) return [];
    const selectedMs = milestoneId ? milestones.find((m) => m.id === milestoneId) : undefined;
    const combined = [...(selectedMs?.goals ?? []), ...projectGoals];
    const seen = new Set<string>();
    const deduped: ProjectGoalAlignmentBadge[] = [];
    for (const g of combined) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      deduped.push(g);
    }
    return deduped;
  })();
  const titleField = fieldControl(`edit-project-task-${task.id}`, { error: titleError, hint: hiddenInTitle !== null });
  const estimateField = fieldControl(`${formId}-estimate`, { error: estimateError });
  const activeSeats = seats.filter((s) => s.status !== 'archived' || s.id === task.assigneePositionId);
  const selectableMilestones = milestones.filter((m) => m.status !== 'archived' || m.id === task.milestoneId);
  const hasMissingCurrentMilestone =
    Boolean(task.milestoneId) && !selectableMilestones.some((m) => m.id === task.milestoneId);

  const pendingStep = stepDraft.trim();
  const effectiveChecklist = normalizeChecklistSteps(
    pendingStep && checklist.length < TASK_CHECKLIST_STEPS_MAX
      ? [...checklist, { text: pendingStep.slice(0, TASK_CHECKLIST_STEP_MAX), done: false }]
      : checklist,
  );
  const effectiveChecklistJson = serializeTaskChecklist(effectiveChecklist);
  const initialPointsText = baseline.points === null ? '' : String(baseline.points);
  const initialEstimateText = baseline.estimatedMinutes === null ? '' : String(baseline.estimatedMinutes);
  const customFieldsChanged = activeCustomFields.filter(
    (f) =>
      !draftsEqualForField(
        f.fieldType,
        customFieldDrafts[f.id] ?? emptyCustomFieldInputDraft(),
        customFieldBaseline[f.id] ?? emptyCustomFieldInputDraft(),
      ),
  );
  const dirty =
    !task.checkedOut &&
    (title !== baseline.title ||
      description !== baseline.description ||
      assignee !== baseline.assignee ||
      dueOn !== baseline.dueOn ||
      effectiveChecklistJson !== baseline.checklistJson ||
      pendingStep !== '' ||
      (cyclesEnabled && (cycleId || null) !== baseline.cycleId) ||
      (pointsEnabled && pointsText !== initialPointsText) ||
      estimateText !== initialEstimateText ||
      priority !== baseline.priority ||
      issueType !== baseline.issueType ||
      (milestoneId || null) !== baseline.milestoneId ||
      !stringArraysEqual(labelIds, baseline.labelIds) ||
      customFieldsChanged.length > 0);

  const busy =
    isSaving ||
    update.isPending ||
    setTaskCycle.isPending ||
    setTaskPoints.isPending ||
    setTaskEstimate.isPending ||
    setTaskMetadata.isPending ||
    setTaskCustomField.isPending;

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canWrite || task.checkedOut || busy) return;
    const nextTitle = title.trim();
    if (!nextTitle) {
      setTitleError(true);
      return;
    }
    if (hasBlankChecklistStep(checklist)) {
      setStepError(true);
      return;
    }
    if (!e.currentTarget.checkValidity()) {
      e.currentTarget.reportValidity();
      return;
    }
    const nextDesc = description.trim() ? description.trim() : null;
    const nextAssignee = assignee || null;
    const patch = {
      ...(nextTitle !== baseline.title ? { title: nextTitle } : {}),
      ...(description !== baseline.description ? { description: nextDesc } : {}),
      ...(nextAssignee !== baseline.assignee ? { assigneePositionId: nextAssignee } : {}),
      ...(dueOn !== baseline.dueOn ? { due: taskDueFromDay(dueOn, tz) } : {}),
      ...(effectiveChecklistJson !== baseline.checklistJson ? { checklist: effectiveChecklist } : {}),
    };
    const nextCycleId = cycleId || null;
    const cycleChanged = cyclesEnabled && nextCycleId !== baseline.cycleId;
    const trimmedPts = pointsText.trim();
    let nextPoints: number | null = null;
    if (pointsEnabled && trimmedPts !== '') {
      const parsedPts = Number(trimmedPts);
      if (
        !Number.isInteger(parsedPts) ||
        parsedPts < PROJECT_TASK_STORY_POINTS_MIN ||
        parsedPts > PROJECT_TASK_STORY_POINTS_MAX
      ) {
        setPointsError(true);
        return;
      }
      nextPoints = parsedPts;
    }
    const pointsChanged = pointsEnabled && nextPoints !== baseline.points;
    const trimmedEstimate = estimateText.trim();
    let nextEstimate: number | null = null;
    if (trimmedEstimate !== '') {
      const parsedEstimate = Number(trimmedEstimate);
      if (
        !Number.isInteger(parsedEstimate) ||
        parsedEstimate < PROJECT_TASK_ESTIMATE_MIN_MINUTES ||
        parsedEstimate > PROJECT_TASK_ESTIMATE_MAX_MINUTES
      ) {
        setEstimateError(true);
        return;
      }
      nextEstimate = parsedEstimate;
    }
    const estimateChanged = nextEstimate !== baseline.estimatedMinutes;
    const nextMilestoneId = milestoneId || null;
    const priorityChanged = priority !== baseline.priority;
    const issueTypeChanged = issueType !== baseline.issueType;
    const milestoneChanged = nextMilestoneId !== baseline.milestoneId;
    const labelsChanged = !stringArraysEqual(labelIds, baseline.labelIds);
    const metadataChanged = priorityChanged || issueTypeChanged || milestoneChanged || labelsChanged;

    const nextCfErrors: Record<string, 'url' | 'money' | null> = {};
    let hasCfError = false;
    for (const cf of customFieldsChanged) {
      const errKind = validateCustomFieldDraft(cf.fieldType, customFieldDrafts[cf.id] ?? emptyCustomFieldInputDraft());
      if (errKind !== null) {
        nextCfErrors[cf.id] = errKind;
        hasCfError = true;
      }
    }
    if (hasCfError) {
      setCustomFieldErrors(nextCfErrors);
      return;
    }

    if (
      Object.keys(patch).length === 0 &&
      !cycleChanged &&
      !pointsChanged &&
      !estimateChanged &&
      !metadataChanged &&
      customFieldsChanged.length === 0
    ) {
      onOpenChange(false);
      return;
    }

    update.reset();
    setTaskCycle.reset();
    setTaskPoints.reset();
    setTaskEstimate.reset();
    setTaskMetadata.reset();
    setTaskCustomField.reset();
    setTitleError(false);
    setStepError(false);
    setPointsError(false);
    setEstimateError(false);

    const submitTaskId = task.id;
    const runFollowups = async () => {
      let anyWriteSucceeded = false;
      setIsSaving(true);
      try {
        if (Object.keys(patch).length > 0) {
          const updated = await update.mutateAsync({
            id: submitTaskId,
            ...patch,
            ...taskRevisionPrecondition(baseline.revision),
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            setChecklist(effectiveChecklist);
            setStepDraft('');
            if (pendingStep) setChecklistEpoch((n) => n + 1);
            setBaseline((prev) => ({
              ...prev,
              title: nextTitle,
              description,
              assignee: nextAssignee ?? '',
              dueOn,
              checklistJson: effectiveChecklistJson,
              revision: updated?.revision ?? (prev.revision !== undefined ? prev.revision + 1 : undefined),
            }));
          }
        }
        if (cycleChanged) {
          await setTaskCycle.mutateAsync({
            projectId,
            taskId: submitTaskId,
            cycleId: nextCycleId,
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            setBaseline((prev) => ({ ...prev, cycleId: nextCycleId }));
          }
        }
        if (pointsChanged) {
          await setTaskPoints.mutateAsync({
            projectId,
            taskId: submitTaskId,
            storyPoints: nextPoints,
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            setBaseline((prev) => ({ ...prev, points: nextPoints }));
          }
        }
        if (estimateChanged) {
          await setTaskEstimate.mutateAsync({
            projectId,
            taskId: submitTaskId,
            estimatedMinutes: nextEstimate,
            expectedEstimatedMinutes: baseline.estimatedMinutes,
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            setBaseline((prev) => ({ ...prev, estimatedMinutes: nextEstimate }));
          }
        }
        if (metadataChanged) {
          const savedMeta = await setTaskMetadata.mutateAsync({
            projectId,
            taskId: submitTaskId,
            ...(priorityChanged ? { priority } : {}),
            ...(issueTypeChanged ? { issueType } : {}),
            ...(milestoneChanged ? { milestoneId: nextMilestoneId } : {}),
            ...(labelsChanged ? { labelIds } : {}),
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            const savedLabelIds = savedMeta?.labels?.map((l) => l.id) ?? labelIds;
            setLabelIds(savedLabelIds);
            setBaseline((prev) => ({
              ...prev,
              priority: savedMeta?.priority ?? priority,
              issueType: savedMeta?.issueType ?? issueType,
              milestoneId: savedMeta?.milestoneId !== undefined ? savedMeta.milestoneId : nextMilestoneId,
              labelIds: savedLabelIds,
            }));
          }
        }
        for (const cf of customFieldsChanged) {
          const cfDraft = customFieldDrafts[cf.id] ?? emptyCustomFieldInputDraft();
          await setTaskCustomField.mutateAsync({
            projectId,
            taskId: submitTaskId,
            fieldId: cf.id,
            value: draftToCustomFieldWriteValue(cf.fieldType, cfDraft),
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (activeRef.current) {
            setCustomFieldBaseline((prev) => ({ ...prev, [cf.id]: cfDraft }));
          }
        }
        if (activeRef.current) {
          onOpenChange(false);
        }
      } catch (err) {
        if (isTaskStaleRevision(err)) {
          void refreshProjectQueries();
        }
      } finally {
        if (activeRef.current) setIsSaving(false);
        if (anyWriteSucceeded) await refreshProjectQueries();
      }
    };
    void runFollowups().catch(() => undefined);
  };

  const handleApplyAiTriage = async (selection: ProjectIssueTriageApplySelection) => {
    if (task.checkedOut || !canWrite) return;
    const nextLabelIds =
      selection.labelIds.length > 0
        ? Array.from(new Set([...labelIds, ...selection.labelIds])).slice(0, PROJECT_TASK_LABELS_MAX)
        : labelIds;
    const savedMeta = await setTaskMetadata.mutateAsync({
      projectId,
      taskId: task.id,
      ...(selection.priority !== undefined ? { priority: selection.priority } : {}),
      ...(selection.issueType !== undefined ? { issueType: selection.issueType } : {}),
      ...(selection.labelIds.length > 0 ? { labelIds: nextLabelIds } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    const appliedPriority = savedMeta?.priority ?? selection.priority ?? priority;
    const appliedIssueType = savedMeta?.issueType ?? selection.issueType ?? issueType;
    const appliedLabelIds =
      savedMeta?.labels?.map((l) => l.id) ?? (selection.labelIds.length > 0 ? nextLabelIds : labelIds);
    if (activeRef.current) {
      if (selection.priority !== undefined) setPriority(appliedPriority);
      if (selection.issueType !== undefined) setIssueType(appliedIssueType);
      if (selection.labelIds.length > 0) setLabelIds(appliedLabelIds);
      setBaseline((prev) => ({
        ...prev,
        ...(selection.priority !== undefined ? { priority: appliedPriority } : {}),
        ...(selection.issueType !== undefined ? { issueType: appliedIssueType } : {}),
        ...(selection.labelIds.length > 0 ? { labelIds: appliedLabelIds } : {}),
      }));
    }
    await refreshProjectQueries();
    toast(t('softwareMeta.aiTriage.appliedToast'), 'success');
  };

  const toggleSection = (key: keyof typeof revealed) => {
    setRevealed((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const doneChecklistCount = checklist.filter((step) => step.done).length;
  const subIssueCount = task.subIssueCount ?? 0;
  const attachmentCount = task.attachmentCount ?? 0;
  const dependencyCount = (task.openBlockerCount ?? 0) + (task.blockingCount ?? 0);
  const githubLinkCount = task.githubLinkCount ?? 0;

  const showChecklist = revealed.checklist || stepDraft.trim() !== '' || stepError;
  const showSubIssues = revealed.subIssues;
  const showAttachments = revealed.attachments;
  const showDependencies = revealed.dependencies;
  const showVy = canWrite && revealed.vy;
  const showGithub = githubEnabled && revealed.github;
  const canShowAttachmentsPill = canWrite || attachmentCount > 0;

  const saveError =
    update.error ??
    setTaskCycle.error ??
    setTaskPoints.error ??
    setTaskEstimate.error ??
    setTaskMetadata.error ??
    setTaskCustomField.error;

  const quickPillClass = (active: boolean) =>
    `inline-flex min-h-8 max-md:min-h-11 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
      active
        ? 'border-primary/40 bg-primary/10 text-foreground'
        : 'border-border bg-card text-foreground hover:bg-muted/60'
    }`;

  return (
    <FormPanel
      testId="edit-project-task-dialog"
      title={t('modals.editTaskTitle')}
      description={
        <span className="inline-flex flex-wrap items-center gap-2">
          {task.taskKey && (
            <span
              className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground"
              data-testid="edit-task-key-badge"
            >
              {task.taskKey}
            </span>
          )}
          <Link
            to="/$slug/tasks/$id"
            params={{ slug, id: task.id }}
            data-testid="edit-task-open-full-page"
            className="inline-flex max-md:min-h-11 items-center rounded text-xs text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {t('modals.openFullPage')}
          </Link>
          {messengerEnabled && (
            <Link
              to={messengerObjectThreadPath(slug, 'task', task.id) as never}
              aria-label={t('messenger.discussTaskAria')}
              data-testid="edit-task-discuss-messenger-link"
              className="inline-flex max-md:min-h-11 items-center gap-1 rounded text-xs text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <NavIcon name="messenger" className="size-3.5 shrink-0" />
              <span>{t('messenger.discuss')}</span>
            </Link>
          )}
        </span>
      }
      wide
      contentClassName="sm:max-w-5xl"
      bodyClassName="grid grid-cols-1 p-0 lg:grid-cols-12 lg:grid-rows-[auto_auto_1fr]"
      formClassName="contents"
      fieldsetClassName="contents"
      noValidate
      formId={formId}
      busy={busy}
      dirty={dirty}
      onClose={() => onOpenChange(false)}
      onSubmit={submit}
      footer={(requestClose) => (
        <>
          <Button type="button" variant="outline" className="max-md:min-h-11" disabled={busy} onClick={requestClose}>
            {tc('cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            className="max-md:min-h-11"
            disabled={task.checkedOut || busy}
            loading={busy}
          >
            {t('modals.saveTask')}
          </Button>
        </>
      )}
      outside={
        <div className="contents">
          <div
            className="min-w-0 lg:col-span-8 lg:col-start-1 lg:row-start-2 lg:row-span-2"
            data-testid="edit-task-outside-sections"
          >
            <div className={showSubIssues ? 'px-5 pb-4 sm:px-6' : 'hidden'} data-testid="edit-task-sub-issues-wrapper">
              <ProjectSubIssuesSection
                slug={slug}
                projectId={projectId}
                taskId={task.id}
                canWrite={canWrite && !task.checkedOut}
                projectTasks={projectTasks}
                onChanged={refreshProjectQueries}
              />
            </div>
            {showDependencies && (
              <div className="px-5 pb-4 sm:px-6">
                <ProjectDependencies
                  projectId={projectId}
                  taskId={task.id}
                  canWrite={canWrite && !task.checkedOut}
                  projectTasks={projectTasks}
                  onChanged={refreshProjectQueries}
                />
              </div>
            )}
            {showGithub && (
              <div className="px-5 pb-4 sm:px-6">
                <ProjectTaskGithubLinks
                  projectId={projectId}
                  taskId={task.id}
                  taskTitle={title || task.title}
                  issueType={issueType}
                  githubEnabled={githubEnabled}
                  canWrite={canWrite && !task.checkedOut}
                  onChanged={refreshProjectQueries}
                />
              </div>
            )}
            <div className="px-5 pb-4 sm:px-6 empty:hidden">
              <ProjectTaskLinkedThreadsSection
                slug={slug}
                projectId={projectId}
                taskId={task.id}
                onNavigateThread={() => onOpenChange(false)}
              />
            </div>
          </div>
          <div
            className="min-w-0 space-y-4 bg-muted/20 px-5 pb-5 lg:col-span-4 lg:col-start-9 lg:row-start-3 lg:border-l lg:border-border"
            data-testid="edit-task-rail-time"
          >
            <div className="border-t border-border pt-3">
              <TaskRecurrenceControl
                projectId={projectId}
                taskId={task.id}
                canEdit={canWrite && !task.checkedOut}
                view={
                  recurrenceOverride ?? {
                    projectId,
                    taskId: task.id,
                    recurrence: task.recurrence ?? null,
                    recurrenceCount: task.recurrenceCount ?? 0,
                    recurrenceLastDue: task.recurrenceLastDue ?? null,
                    recurrenceNextAt: task.recurrenceNextAt ?? null,
                    recurrenceSourceTaskId: task.recurrenceSourceTaskId ?? null,
                  }
                }
                onUpdated={(next) => {
                  setRecurrenceOverride(next);
                  refreshProjectQueries();
                }}
              />
            </div>
            <TaskTimeTrackingPanel
              projectId={projectId}
              taskId={task.id}
              taskTitle={taskTitleText(task)}
              canWrite={canWrite && !task.checkedOut}
            />
          </div>
        </div>
      }
    >
      {/* Left Main Column (Linear/Plane primary workspace) */}
      <div
        className="min-w-0 space-y-5 px-5 py-5 sm:px-6 lg:col-span-8 lg:col-start-1 lg:row-start-1"
        data-testid="edit-task-main-column"
      >
        {task.checkedOut && (
          <Alert className="border-warning/30 bg-warning/10">
            <NavIcon name="agents" className="text-warning" />
            <AlertDescription className="text-xs text-foreground">{t('task.checkedOutLocked')}</AlertDescription>
          </Alert>
        )}

        {(task.openBlockerCount ?? 0) > 0 && (
          <Alert data-testid="edit-task-open-blockers-warning">
            <AlertDescription>
              {t('dependencies.moveBlockedWarning', { count: task.openBlockerCount ?? 0 })}
            </AlertDescription>
          </Alert>
        )}

        {saveError && <ErrorText>{errorMessage(saveError)}</ErrorText>}

        <div className="space-y-1.5">
          <Label htmlFor={titleField.id} className="sr-only">
            {t('modals.taskTitleLabel')}
          </Label>
          <Input
            {...titleField}
            autoFocus={!task.checkedOut && initialSection !== 'vy'}
            required
            disabled={task.checkedOut}
            maxLength={300}
            className="h-auto min-h-11 border-transparent bg-transparent px-2 py-1.5 text-lg leading-snug font-semibold text-foreground shadow-none transition-colors hover:border-border/80 hover:bg-muted/30 focus-visible:border-ring focus-visible:bg-background sm:text-xl"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              if (titleError && e.target.value.trim()) setTitleError(false);
            }}
          />
          <FieldError id={titleField.id}>{titleError ? t('errors.taskTitleRequired') : null}</FieldError>
          {hiddenInTitle !== null && (
            <p id={fieldHintId(titleField.id)} className="break-words text-xs text-warning" data-testid="task-title-hidden">
              {tt('titleHidden', { marked: hiddenInTitle })}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`edit-desc-${task.id}`} className="sr-only">
            {t('modals.taskDescLabel')}
          </Label>
          <Textarea
            id={`edit-desc-${task.id}`}
            rows={4}
            disabled={task.checkedOut}
            maxLength={10000}
            placeholder={t('modals.taskDescPlaceholder')}
            className="min-h-24 resize-y border-transparent bg-muted/20 px-3 py-2 text-sm leading-relaxed text-foreground shadow-none transition-colors placeholder:text-muted-foreground hover:border-border/80 focus-visible:border-ring focus-visible:bg-background"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
          />
        </div>

        <div
          role="group"
          aria-label={t('modals.quickAddBarLabel')}
          className="flex flex-wrap items-center gap-1.5 border-y border-border py-2.5"
          data-testid="edit-task-quick-add-strip"
        >
          <button
            type="button"
            aria-expanded={showChecklist}
            data-testid="edit-task-toggle-checklist"
            className={quickPillClass(showChecklist)}
            onClick={() => toggleSection('checklist')}
          >
            <ProjectIcon name="checklist" className="size-3.5 text-muted-foreground" />
            <span>
              {checklist.length > 0
                ? t('modals.quickAddChecklistCount', { done: String(doneChecklistCount), total: String(checklist.length) })
                : t('modals.quickAddChecklist')}
            </span>
          </button>

          <button
            type="button"
            aria-expanded={showSubIssues}
            data-testid="edit-task-toggle-sub-issues"
            className={quickPillClass(showSubIssues)}
            onClick={() => toggleSection('subIssues')}
          >
            <ProjectIcon name="folderTree" className="size-3.5 text-muted-foreground" />
            <span>
              {subIssueCount > 0
                ? t('modals.quickAddSubIssuesCount', { count: String(subIssueCount) })
                : t('modals.quickAddSubIssues')}
            </span>
          </button>

          {canShowAttachmentsPill && (
            <button
              type="button"
              aria-expanded={showAttachments}
              data-testid="edit-task-toggle-attachments"
              className={quickPillClass(showAttachments)}
              onClick={() => toggleSection('attachments')}
            >
              <ProjectIcon name="paperclip" className="size-3.5 text-muted-foreground" />
              <span>
                {attachmentCount > 0
                  ? t('modals.quickAddAttachmentsCount', { count: String(attachmentCount) })
                  : t('modals.quickAddAttachments')}
              </span>
            </button>
          )}

          <button
            type="button"
            aria-expanded={showDependencies}
            data-testid="edit-task-toggle-dependencies"
            className={quickPillClass(showDependencies)}
            onClick={() => toggleSection('dependencies')}
          >
            <ProjectIcon name="link" className="size-3.5 text-muted-foreground" />
            <span>
              {dependencyCount > 0
                ? t('modals.quickAddDependenciesCount', { count: String(dependencyCount) })
                : t('modals.quickAddDependencies')}
            </span>
          </button>

          {canWrite && (
            <button
              type="button"
              aria-expanded={showVy}
              data-testid="edit-task-toggle-vy"
              className={quickPillClass(showVy)}
              onClick={() => toggleSection('vy')}
            >
              <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
              <span>{t('modals.quickAddVy')}</span>
            </button>
          )}

          {githubEnabled && (
            <button
              type="button"
              aria-expanded={showGithub}
              data-testid="edit-task-toggle-github"
              className={quickPillClass(showGithub)}
              onClick={() => toggleSection('github')}
            >
              <ProjectIcon name="gitBranch" className="size-3.5 text-muted-foreground" />
              <span>
                {githubLinkCount > 0
                  ? t('modals.quickAddGithubCount', { count: String(githubLinkCount) })
                  : t('modals.quickAddGithub')}
              </span>
            </button>
          )}
        </div>

        {showChecklist && (
          <div data-testid="edit-task-checklist-section">
            <TaskChecklistEditor
              key={checklistEpoch}
              idPrefix={`edit-project-task-${task.id}`}
              disabled={task.checkedOut}
              label={t('modals.taskChecklistLabel')}
              value={checklist}
              onDraftChange={setStepDraft}
              stepError={stepError}
              onChange={(next) => {
                setChecklist(next);
                if (stepError && !hasBlankChecklistStep(next)) setStepError(false);
              }}
            />
          </div>
        )}

        <div className={showAttachments ? '' : 'hidden'} data-testid="edit-task-attachments-wrapper">
          <ProjectTaskAttachmentsSection
            slug={slug}
            projectId={projectId}
            taskId={task.id}
            projectTaskId={task.projectTaskId}
            canWrite={canWrite && !task.checkedOut}
            onChanged={() => {
              setRevealed((prev) => (prev.attachments ? prev : { ...prev, attachments: true }));
              void refreshProjectQueries();
            }}
          />
        </div>
        {canWrite && (
          <div
            ref={vySectionRef}
            tabIndex={showVy ? -1 : undefined}
            data-testid="edit-task-vy-section"
            className={
              showVy
                ? 'scroll-mt-4 space-y-3 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-ring'
                : 'hidden'
            }
          >
            <ProjectIssueTriageCard
              slug={slug}
              projectId={projectId}
              taskId={task.id}
              canSuggest={!task.checkedOut}
              applying={setTaskMetadata.isPending}
              onApply={handleApplyAiTriage}
              testIdPrefix="edit-task-ai-triage"
            />
            <ProjectTaskVyAssistPanel
              projectId={projectId}
              taskId={task.id}
              disabled={task.checkedOut}
            />
          </div>
        )}
      </div>

      {/* Right Properties Rail */}
      <section
        aria-label={t('modals.propertiesHeading')}
        className="min-w-0 space-y-4 border-t border-border bg-muted/20 px-5 py-5 lg:col-span-4 lg:col-start-9 lg:row-start-1 lg:row-span-2 lg:border-t-0 lg:border-l"
        data-testid="edit-task-properties-rail"
      >
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {t('modals.propertiesHeading')}
        </h3>

        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-12 items-center gap-2">
            <span className="col-span-5 text-muted-foreground">{t('task.colStatus')}</span>
            <div className="col-span-7 min-w-0">
              <Badge variant={taskStatusVariant(task.status)} data-testid="edit-task-status-badge">
                {tt(`status.${task.status}`)}
              </Badge>
            </div>
          </div>

          <div className="grid grid-cols-12 items-center gap-2">
            <Label htmlFor={`edit-priority-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
              {t('softwareMeta.taskMeta.priority')}
            </Label>
            <div className="col-span-7 min-w-0">
              <NativeSelect
                id={`edit-priority-${task.id}`}
                className="w-full max-md:[&>select]:min-h-11"
                disabled={task.checkedOut || !canWrite}
                value={priority}
                onChange={(e) => setPriority(e.target.value as ProjectTaskPriority)}
                data-testid="edit-task-priority-select"
              >
                {PROJECT_TASK_PRIORITIES.map((p) => (
                  <NativeSelectOption key={p} value={p}>
                    {t(`softwareMeta.priorities.${p}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-12 items-center gap-2">
            <Label htmlFor={`edit-issue-type-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
              {t('softwareMeta.taskMeta.issueType')}
            </Label>
            <div className="col-span-7 min-w-0">
              <NativeSelect
                id={`edit-issue-type-${task.id}`}
                className="w-full max-md:[&>select]:min-h-11"
                disabled={task.checkedOut || !canWrite}
                value={issueType}
                onChange={(e) => setIssueType(e.target.value as ProjectTaskIssueType)}
                data-testid="edit-task-issue-type-select"
              >
                {PROJECT_TASK_ISSUE_TYPES.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`softwareMeta.issueTypes.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-12 items-center gap-2">
            <Label htmlFor={`edit-seat-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
              {t('modals.taskSeatLabel')}
            </Label>
            <div className="col-span-7 min-w-0">
              <NativeSelect
                id={`edit-seat-${task.id}`}
                className="w-full max-md:[&>select]:min-h-11"
                disabled={task.checkedOut}
                value={assignee}
                onChange={(e) => setAssignee(e.target.value)}
              >
                <NativeSelectOption value="">{rootAssignee}</NativeSelectOption>
                {activeSeats.map((seat) => (
                  <NativeSelectOption key={seat.id} value={seat.id}>
                    {seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid grid-cols-12 items-center gap-2">
            <Label htmlFor={`edit-due-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
              {t('modals.taskDueLabel')}
            </Label>
            <div className="col-span-7 min-w-0">
              <DateInput
                id={`edit-due-${task.id}`}
                className="w-full"
                inputClassName="max-md:min-h-11"
                disabled={task.checkedOut}
                value={dueOn}
                onChange={setDueOn}
                aria-label={t('modals.taskDueLabel')}
              />
            </div>
          </div>

          <div className="space-y-3 border-t border-border pt-3">
            <div className="grid grid-cols-12 items-center gap-2">
              <Label htmlFor={`edit-milestone-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
                {t('softwareMeta.taskMeta.milestone')}
              </Label>
              <div className="col-span-7 min-w-0">
                <NativeSelect
                  id={`edit-milestone-${task.id}`}
                  className="w-full max-md:[&>select]:min-h-11"
                  disabled={task.checkedOut || !canWrite}
                  value={milestoneId}
                  onChange={(e) => setMilestoneId(e.target.value)}
                  data-testid="edit-task-milestone-select"
                >
                  <NativeSelectOption value="">{t('softwareMeta.milestoneOptionNone')}</NativeSelectOption>
                  {hasMissingCurrentMilestone && task.milestoneId && (
                    <NativeSelectOption value={task.milestoneId} disabled>
                      {task.milestoneName ?? task.milestoneId}
                    </NativeSelectOption>
                  )}
                  {selectableMilestones.map((ms) => (
                    <NativeSelectOption
                      key={ms.id}
                      value={ms.id}
                      disabled={ms.status === 'archived' && ms.id !== task.milestoneId}
                    >
                      {ms.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {cyclesEnabled && (
              <div className="grid grid-cols-12 items-center gap-2">
                <Label htmlFor={`edit-cycle-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
                  {t('cycles.taskCycleLabel')}
                </Label>
                <div className="col-span-7 min-w-0">
                  <NativeSelect
                    id={`edit-cycle-${task.id}`}
                    className="w-full max-md:[&>select]:min-h-11"
                    disabled={task.checkedOut || !canWrite}
                    value={cycleId}
                    onChange={(e) => setCycleId(e.target.value)}
                  >
                    <NativeSelectOption value="">{t('cycles.backlogOption')}</NativeSelectOption>
                    {cycles
                      .filter((c) => c.status !== 'completed' || c.id === task.cycleId)
                      .map((c) => (
                        <NativeSelectOption key={c.id} value={c.id} disabled={c.status === 'completed'}>
                          {t('cycles.cycleLabel', { number: c.number, name: c.name })}
                        </NativeSelectOption>
                      ))}
                  </NativeSelect>
                </div>
              </div>
            )}

            {pointsEnabled && (
              <div className="space-y-1">
                <div className="grid grid-cols-12 items-center gap-2">
                  <Label htmlFor={`edit-points-${task.id}`} className="col-span-5 text-xs font-normal text-muted-foreground">
                    {t('cycles.pointsInputLabel')}
                  </Label>
                  <div className="col-span-7 min-w-0">
                    <Input
                      id={`edit-points-${task.id}`}
                      type="number"
                      min={PROJECT_TASK_STORY_POINTS_MIN}
                      max={PROJECT_TASK_STORY_POINTS_MAX}
                      step={1}
                      inputMode="numeric"
                      aria-invalid={pointsError || undefined}
                      className="max-md:min-h-11"
                      disabled={task.checkedOut || !canWrite}
                      placeholder={t('cycles.pointsPlaceholder')}
                      value={pointsText}
                      onChange={(e) => {
                        setPointsText(e.target.value);
                        if (pointsError) setPointsError(false);
                      }}
                    />
                  </div>
                </div>
                {pointsError && <ErrorText>{t('cycles.pointsInvalid')}</ErrorText>}
              </div>
            )}

            <div className="space-y-1">
              <div className="grid grid-cols-12 items-center gap-2">
                <Label htmlFor={estimateField.id} className="col-span-5 text-xs font-normal text-muted-foreground">
                  {t('modals.taskEstimateLabel')}
                </Label>
                <div className="col-span-7 min-w-0">
                  <Input
                    {...estimateField}
                    type="number"
                    min={PROJECT_TASK_ESTIMATE_MIN_MINUTES}
                    max={PROJECT_TASK_ESTIMATE_MAX_MINUTES}
                    step={15}
                    inputMode="numeric"
                    className="max-md:min-h-11"
                    disabled={task.checkedOut || !canWrite}
                    placeholder={t('modals.taskEstimatePlaceholder')}
                    value={estimateText}
                    onChange={(e) => {
                      setEstimateText(e.target.value);
                      if (estimateError) setEstimateError(false);
                    }}
                    data-testid="edit-task-estimate-input"
                  />
                </div>
              </div>
              {estimateError && (
                <ErrorText id={fieldErrorId(estimateField.id)}>{t('modals.taskEstimateInvalid')}</ErrorText>
              )}
            </div>
          </div>

          <div className="space-y-1.5 border-t border-border pt-3">
            <span className="block text-xs text-muted-foreground">{t('softwareMeta.taskMeta.labels')}</span>
            <ProjectTaskLabelsSelector
              labels={labels}
              selectedIds={labelIds}
              onChange={setLabelIds}
              disabled={task.checkedOut || !canWrite}
            />
          </div>

          {inheritedGoals.length > 0 && (
            <div className="space-y-1.5 border-t border-border pt-3" data-testid="task-dialog-inherited-goals">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="text-xs font-medium text-foreground">{t('goals.taskInheritedGoalsLabel')}</span>
                <span className="text-xs text-muted-foreground">{t('goals.taskInheritedGoalsHint')}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {inheritedGoals.map((goal) => (
                  <a
                    key={goal.id}
                    href={`/${encodeURIComponent(slug)}/projects?tab=goals`}
                    className="inline-flex max-md:min-h-11 items-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    data-testid={`task-dialog-goal-badge-${goal.id}`}
                  >
                    <Badge
                      variant="outline"
                      className="gap-1 border-primary/40 bg-primary/5 text-foreground hover:bg-primary/10"
                    >
                      <ProjectIcon name="target" className="size-3 text-primary" />
                      <span className="max-w-44 truncate">{goal.title}</span>
                      <span className="tabular-nums text-muted-foreground">{goal.computedProgressPct}%</span>
                    </Badge>
                  </a>
                ))}
              </div>
            </div>
          )}

          {activeCustomFields.length > 0 && (
            <div className="space-y-3 border-t border-border pt-3" data-testid="edit-task-custom-fields">
              <p className="text-xs font-semibold text-foreground">{t('customFields.taskSectionHeading')}</p>
              {canWrite && !task.checkedOut && (
                <ProjectTaskVyFillSuggestionsBar
                  projectId={projectId}
                  taskId={task.id}
                  fields={activeCustomFields}
                  emptyFieldCount={
                    activeCustomFields.filter((cf) => !(task.customFields ?? []).some((v) => v.fieldId === cf.id)).length
                  }
                  disabled={task.checkedOut || !canWrite || setTaskCustomField.isPending}
                  onApply={async (suggestion) => {
                    const res = await setTaskCustomField.mutateAsync({
                      projectId,
                      taskId: task.id,
                      fieldId: suggestion.fieldId,
                      value: suggestion.value,
                      idempotencyKey: crypto.randomUUID(),
                    });
                    if (res.value) {
                      setCustomFieldDrafts((prev) => ({
                        ...prev,
                        [suggestion.fieldId]: draftFromTaskCustomFieldValue(res.value),
                      }));
                      setCustomFieldErrors((prev) => ({ ...prev, [suggestion.fieldId]: null }));
                    }
                    await refreshProjectQueries();
                  }}
                />
              )}
              <div className="space-y-3">
                {activeCustomFields.map((cf) => (
                  <ProjectCustomFieldTypedControl
                    key={cf.id}
                    idPrefix={`edit-task-${task.id}`}
                    field={cf}
                    draft={customFieldDrafts[cf.id] ?? emptyCustomFieldInputDraft()}
                    disabled={task.checkedOut || !canWrite}
                    errorKind={customFieldErrors[cf.id] ?? null}
                    onChange={(nextDraft) => {
                      setCustomFieldDrafts((prev) => ({ ...prev, [cf.id]: nextDraft }));
                      setCustomFieldErrors((prev) => ({ ...prev, [cf.id]: null }));
                    }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    </FormPanel>
  );
}

export function buildProjectDetailsUpdateInput(params: {
  projectId: string;
  name: string;
  description: string | null;
  visibility: ProjectVisibility;
  currentVisibility: ProjectVisibility;
  cyclesEnabled: boolean;
  cycleDurationWeeks: number;
  pointsEnabled: boolean;
  billingMode?: ProjectBillingMode | null | undefined;
  budgetAmount?: string | null | undefined;
  budgetCurrency?: ProjectBudgetCurrency | undefined;
  budgetHours?: string | null | undefined;
  defaultHourlyCostRate?: string | null | undefined;
  hrOkrObjectiveId?: string | null | undefined;
  hrOkrKeyResultId?: string | null | undefined;
}): ProjectUpdateInput {
  return {
    projectId: params.projectId,
    name: params.name,
    description: params.description,
    // Omit unchanged visibility so saving name/description/cycles never overwrites a concurrent org <-> private transition.
    ...(params.visibility !== params.currentVisibility ? { visibility: params.visibility } : {}),
    cyclesEnabled: params.cyclesEnabled,
    cycleDurationWeeks: params.cycleDurationWeeks,
    pointsEnabled: params.pointsEnabled,
    ...(params.billingMode !== undefined ? { billingMode: params.billingMode } : {}),
    ...(params.budgetAmount !== undefined ? { budgetAmount: params.budgetAmount } : {}),
    ...(params.budgetCurrency !== undefined ? { budgetCurrency: params.budgetCurrency } : {}),
    ...(params.budgetHours !== undefined ? { budgetHours: params.budgetHours } : {}),
    ...(params.defaultHourlyCostRate !== undefined ? { defaultHourlyCostRate: params.defaultHourlyCostRate } : {}),
    ...(params.hrOkrObjectiveId !== undefined ? { hrOkrObjectiveId: params.hrOkrObjectiveId } : {}),
    ...(params.hrOkrKeyResultId !== undefined ? { hrOkrKeyResultId: params.hrOkrKeyResultId } : {}),
  };
}

export function ProjectSettingsDialog({
  open,
  onOpenChange,
  orgSlug,
  project,
  members,
  canConfigureGithub = false,
  onOpenGithubSettings,
  onOpenCustomFields,
  onOpenAutomations,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug?: string | undefined;
  project: ProjectDetail;
  members: ProjectBoard['members'];
  canConfigureGithub?: boolean;
  onOpenGithubSettings?: (() => void) | undefined;
  onOpenCustomFields?: (() => void) | undefined;
  onOpenAutomations?: (() => void) | undefined;
}) {
  if (!open) return null;
  return (
    <ProjectSettingsPanel
      key={project.id}
      orgSlug={orgSlug}
      project={project}
      members={members}
      canConfigureGithub={canConfigureGithub}
      onOpenGithubSettings={onOpenGithubSettings}
      onOpenCustomFields={onOpenCustomFields}
      onOpenAutomations={onOpenAutomations}
      onOpenChange={onOpenChange}
    />
  );
}

function buildMetaDraftsMap(
  activeFields: readonly ProjectMetaField[],
  values: readonly ProjectMetaFieldValue[],
): Record<string, MetaFieldInputDraft> {
  const out: Record<string, MetaFieldInputDraft> = {};
  const valueByFieldId = new Map(values.map((v) => [v.fieldId, v]));
  for (const mf of activeFields) {
    out[mf.id] = draftFromProjectMetaFieldValue(valueByFieldId.get(mf.id), mf);
  }
  return out;
}

function ProjectSettingsPanel({
  onOpenChange,
  orgSlug,
  project,
  members,
  canConfigureGithub,
  onOpenGithubSettings,
  onOpenCustomFields,
  onOpenAutomations,
}: {
  onOpenChange: (open: boolean) => void;
  orgSlug?: string | undefined;
  project: ProjectDetail;
  members: ProjectBoard['members'];
  canConfigureGithub: boolean;
  onOpenGithubSettings?: (() => void) | undefined;
  onOpenCustomFields?: (() => void) | undefined;
  onOpenAutomations?: (() => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const formId = useId();
  const resolvedSlug = orgSlug ?? captureCurrentOrg() ?? '';
  const activeSlugRef = useRef(resolvedSlug);
  activeSlugRef.current = resolvedSlug;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // `projects.board` returns `board.project` without org meta fields/values; fetch `projects.get`
  // when missing so ProjectSettingsPanel always renders and hydrates org meta fields live.
  const needsMetaQuery = project.metaFields === undefined || project.metaFieldValues === undefined;
  const detailQueryOptions = orpc.projects.get.queryOptions({ input: { id: project.id } });
  const detailQuery = useQuery<ProjectDetail>({
    queryKey: detailQueryOptions.queryKey,
    enabled: needsMetaQuery,
    retry: false,
    placeholderData: createOrgScopedKeepPreviousData(queryClient, resolvedSlug, () => readLiveOrgSlug()),
    queryFn: async () => {
      const originOrg = resolvedSlug;
      const originLiveOrg = captureCurrentOrg();
      const originEpoch = getCacheEpoch(queryClient);
      let clientForOrgFn: ((s: string) => typeof apiModule.client) | undefined;
      try {
        clientForOrgFn = (apiModule as { clientForOrg?: (s: string) => typeof apiModule.client }).clientForOrg;
      } catch {
        clientForOrgFn = undefined;
      }
      let result: ProjectDetail;
      if (originOrg && typeof clientForOrgFn === 'function') {
        result = await clientForOrgFn(originOrg).projects.get({ id: project.id });
      } else {
        let directClient: typeof apiModule.client | undefined;
        try {
          directClient = (apiModule as { client?: typeof apiModule.client }).client;
        } catch {
          directClient = undefined;
        }
        result = directClient
          ? await directClient.projects.get({ id: project.id })
          : await orpc.projects.get.call({ id: project.id });
      }
      if (
        getCacheEpoch(queryClient) !== originEpoch ||
        !isSameProjectOrgContext(originLiveOrg) ||
        (originOrg !== '' && !isSameOrgContext(originOrg, activeSlugRef))
      ) {
        throw new Error('Stale org context');
      }
      return result;
    },
  });

  const resolvedMetaFields = project.metaFields ?? detailQuery.data?.metaFields ?? [];
  const resolvedMetaFieldValues = project.metaFieldValues ?? detailQuery.data?.metaFieldValues ?? [];
  const activeMetaFields = resolvedMetaFields.filter((f) => f.archivedAt === null);

  const initialHasBudget =
    (project.billingMode !== null && project.billingMode !== undefined) ||
    (project.budgetAmount !== null && project.budgetAmount !== undefined) ||
    (project.budgetHours !== null && project.budgetHours !== undefined) ||
    (project.defaultHourlyCostRate !== null && project.defaultHourlyCostRate !== undefined);

  const initialBaseline = {
    name: project.name,
    description: project.description ?? '',
    visibility: project.visibility,
    cyclesEnabled: project.cyclesEnabled ?? false,
    cycleDurationWeeks: project.cycleDurationWeeks ?? 2,
    pointsEnabled: project.pointsEnabled ?? false,
    billingMode: (project.billingMode ?? '') as '' | ProjectBillingMode,
    budgetCurrency: (project.budgetCurrency ?? 'VND') as ProjectBudgetCurrency,
    budgetAmount: project.budgetAmount ?? '',
    budgetHours: project.budgetHours ?? '',
    defaultHourlyCostRate: project.defaultHourlyCostRate ?? '',
    hrOkrObjectiveId: project.hrOkrObjectiveId ?? '',
    hrOkrKeyResultId: project.hrOkrKeyResultId ?? '',
  };

  const [name, setName] = useState(initialBaseline.name);
  const [description, setDescription] = useState(initialBaseline.description);
  const [visibility, setVisibility] = useState<ProjectVisibility>(initialBaseline.visibility);
  const [cyclesEnabled, setCyclesEnabled] = useState(initialBaseline.cyclesEnabled);
  const [cycleDurationWeeks, setCycleDurationWeeks] = useState(initialBaseline.cycleDurationWeeks);
  const [pointsEnabled, setPointsEnabled] = useState(initialBaseline.pointsEnabled);
  const [hrOkrObjectiveId, setHrOkrObjectiveId] = useState(initialBaseline.hrOkrObjectiveId);
  const [hrOkrKeyResultId, setHrOkrKeyResultId] = useState(initialBaseline.hrOkrKeyResultId);
  const [budgetExpanded, setBudgetExpanded] = useState(initialHasBudget);
  const [budgetDraft, setBudgetDraft] = useState<ProjectBudgetDraft>({
    billingMode: initialBaseline.billingMode,
    budgetCurrency: initialBaseline.budgetCurrency,
    budgetAmount: initialBaseline.budgetAmount,
    budgetHours: initialBaseline.budgetHours,
    defaultHourlyCostRate: initialBaseline.defaultHourlyCostRate,
  });
  const [budgetAmountError, setBudgetAmountError] = useState(false);
  const [budgetHoursError, setBudgetHoursError] = useState(false);
  const [budgetCostRateError, setBudgetCostRateError] = useState(false);
  const [baseline, setBaseline] = useState(initialBaseline);
  const [nameError, setNameError] = useState(false);
  const [metaState, setMetaState] = useState<{
    drafts: Record<string, MetaFieldInputDraft>;
    baseline: Record<string, MetaFieldInputDraft>;
  }>(() => {
    const initial = buildMetaDraftsMap(activeMetaFields, resolvedMetaFieldValues);
    return { drafts: initial, baseline: initial };
  });
  const [metaFieldErrors, setMetaFieldErrors] = useState<Record<string, MetaFieldDraftErrorKind>>({});
  const [savingAll, setSavingAll] = useState(false);

  useEffect(() => {
    const nextFields = (project.metaFields ?? detailQuery.data?.metaFields ?? []).filter(
      (f) => f.archivedAt === null,
    );
    if (nextFields.length === 0) return;
    const nextValues = project.metaFieldValues ?? detailQuery.data?.metaFieldValues ?? [];
    const valueByFieldId = new Map(nextValues.map((v) => [v.fieldId, v]));
    setMetaState((prev) => {
      let changed = false;
      const nextDrafts = { ...prev.drafts };
      const nextBaseline = { ...prev.baseline };
      for (const mf of nextFields) {
        const serverDraft = draftFromProjectMetaFieldValue(valueByFieldId.get(mf.id), mf);
        const prevBase = prev.baseline[mf.id];
        const prevDraft = prev.drafts[mf.id];
        if (!prevBase || !metaFieldDraftsEqual(mf.fieldType, prevBase, serverDraft)) {
          nextBaseline[mf.id] = serverDraft;
          changed = true;
        }
        if (
          prevDraft === undefined ||
          (prevBase !== undefined &&
            metaFieldDraftsEqual(mf.fieldType, prevDraft, prevBase) &&
            !metaFieldDraftsEqual(mf.fieldType, prevDraft, serverDraft))
        ) {
          nextDrafts[mf.id] = serverDraft;
          changed = true;
        }
      }
      return changed ? { drafts: nextDrafts, baseline: nextBaseline } : prev;
    });
  }, [project.metaFields, project.metaFieldValues, detailQuery.data]);

  const update = useMutation(orpc.projects.update.mutationOptions());
  const setMetaFieldValue = useMutation({
    mutationFn: (vars: {
      originOrg: string;
      projectId: string;
      fieldId: string;
      value: ReturnType<typeof draftToMetaFieldWriteValue>;
      idempotencyKey: string;
    }) => {
      const payload = {
        projectId: vars.projectId,
        fieldId: vars.fieldId,
        value: vars.value,
        idempotencyKey: vars.idempotencyKey,
      };
      // Partial vi.mock namespace proxies throw when reading omitted optional exports (#9331).
      let clientForOrgFn: ((s: string) => typeof apiModule.client) | undefined;
      try {
        clientForOrgFn = (apiModule as { clientForOrg?: (s: string) => typeof apiModule.client }).clientForOrg;
      } catch {
        clientForOrgFn = undefined;
      }
      if (vars.originOrg && typeof clientForOrgFn === 'function') {
        return clientForOrgFn(vars.originOrg).projects.metaFields.setValue(payload);
      }
      let directClient: typeof apiModule.client | undefined;
      try {
        directClient = (apiModule as { client?: typeof apiModule.client }).client;
      } catch {
        directClient = undefined;
      }
      if (directClient) {
        return directClient.projects.metaFields.setValue(payload);
      }
      return orpc.projects.metaFields.setValue.call(payload);
    },
  });
  const setStatus = useMutation(orpc.projects.setStatus.mutationOptions({ onSuccess: refreshProjectQueries }));
  const setOwner = useMutation(orpc.projects.setOwner.mutationOptions({ onSuccess: refreshProjectQueries }));
  const addMember = useMutation(orpc.projects.addMember.mutationOptions({ onSuccess: refreshProjectQueries }));
  const removeMember = useMutation(orpc.projects.removeMember.mutationOptions({ onSuccess: refreshProjectQueries }));
  const archive = useMutation(
    orpc.projects.archive.mutationOptions({
      onSuccess: () => {
        refreshProjectQueries();
        onOpenChange(false);
      },
    }),
  );

  const editable = project.canManage && project.status !== 'archived';
  const nameField = fieldControl(`settings-project-name-${project.id}`, { error: nameError });
  const otherMutationError = setStatus.error ?? setOwner.error ?? addMember.error ?? removeMember.error ?? archive.error;
  const eligibleOwners = members.filter((m) => m.role !== 'viewer');
  const projectMemberCount = members.filter((m) => m.onProject).length;
  const budgetDirty =
    budgetDraft.billingMode !== baseline.billingMode ||
    budgetDraft.budgetCurrency !== baseline.budgetCurrency ||
    budgetDraft.budgetAmount.trim() !== baseline.budgetAmount.trim() ||
    budgetDraft.budgetHours.trim() !== baseline.budgetHours.trim() ||
    (budgetDraft.defaultHourlyCostRate ?? '').trim() !== baseline.defaultHourlyCostRate.trim();
  const hrOkrDirty =
    hrOkrObjectiveId !== baseline.hrOkrObjectiveId ||
    hrOkrKeyResultId !== baseline.hrOkrKeyResultId;
  const detailsDirty =
    name !== baseline.name ||
    description !== baseline.description ||
    visibility !== baseline.visibility ||
    cyclesEnabled !== baseline.cyclesEnabled ||
    cycleDurationWeeks !== baseline.cycleDurationWeeks ||
    pointsEnabled !== baseline.pointsEnabled ||
    budgetDirty ||
    hrOkrDirty;
  const dirtyMetaFields = activeMetaFields.filter(
    (mf) =>
      !metaFieldDraftsEqual(
        mf.fieldType,
        metaState.drafts[mf.id] ?? emptyMetaFieldInputDraft(mf),
        metaState.baseline[mf.id] ?? emptyMetaFieldInputDraft(mf),
      ),
  );
  const dirty = editable && (detailsDirty || dirtyMetaFields.length > 0);
  const busy = savingAll || update.isPending || setMetaFieldValue.isPending;

  const saveDetails = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editable || busy) return;
    if (hasInvalidDate(e.currentTarget)) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setNameError(true);
      return;
    }
    const validAmount = isValidBudgetAmountInput(budgetDraft.budgetAmount);
    const validHours = isValidBudgetHoursInput(budgetDraft.budgetHours);
    const validCostRate = isValidBudgetCostRateInput(budgetDraft.defaultHourlyCostRate ?? '');
    setBudgetAmountError(!validAmount);
    setBudgetHoursError(!validHours);
    setBudgetCostRateError(!validCostRate);
    if (!validAmount || !validHours || !validCostRate) return;

    const nextMetaErrors: Record<string, MetaFieldDraftErrorKind> = {};
    let hasMetaError = false;
    for (const mf of dirtyMetaFields) {
      const errKind = validateMetaFieldDraft(mf.fieldType, metaState.drafts[mf.id] ?? emptyMetaFieldInputDraft(mf));
      if (errKind !== null) {
        nextMetaErrors[mf.id] = errKind;
        hasMetaError = true;
      }
    }
    if (hasMetaError) {
      setMetaFieldErrors(nextMetaErrors);
      return;
    }

    const nextDesc = description.trim() ? description.trim() : null;
    const nextBillingMode = budgetDraft.billingMode === '' ? null : budgetDraft.billingMode;
    const nextBudgetAmount = budgetDraft.budgetAmount.trim() === '' ? null : budgetDraft.budgetAmount.trim();
    const nextBudgetHours = budgetDraft.budgetHours.trim() === '' ? null : budgetDraft.budgetHours.trim();
    const nextDefaultCostRate =
      (budgetDraft.defaultHourlyCostRate ?? '').trim() === ''
        ? null
        : (budgetDraft.defaultHourlyCostRate ?? '').trim();

    const originOrg = resolvedSlug;
    const originLiveOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const sameOrgAndEpoch = () =>
      getCacheEpoch(queryClient) === originEpoch &&
      isSameProjectOrgContext(originLiveOrg) &&
      (!originOrg || isSameOrgContext(originOrg, activeSlugRef));

    update.reset();
    setMetaFieldValue.reset();

    const runSave = async () => {
      let anyWriteSucceeded = false;
      let metaSavedCount = 0;
      setSavingAll(true);
      try {
        if (detailsDirty || dirtyMetaFields.length === 0) {
          await update.mutateAsync({
            ...buildProjectDetailsUpdateInput({
              projectId: project.id,
              name: trimmed,
              description: nextDesc,
              visibility,
              currentVisibility: baseline.visibility,
              cyclesEnabled,
              cycleDurationWeeks,
              pointsEnabled,
              ...(budgetDirty
                ? {
                    billingMode: nextBillingMode,
                    budgetCurrency: budgetDraft.budgetCurrency,
                    budgetAmount: nextBudgetAmount,
                    budgetHours: nextBudgetHours,
                    defaultHourlyCostRate: nextDefaultCostRate,
                  }
                : {}),
              ...(hrOkrDirty
                ? {
                    hrOkrObjectiveId: hrOkrObjectiveId || null,
                    hrOkrKeyResultId: hrOkrObjectiveId ? (hrOkrKeyResultId || null) : null,
                  }
                : {}),
            }),
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          if (mountedRef.current && sameOrgAndEpoch()) {
            const savedDesc = nextDesc ?? '';
            const savedAmount = nextBudgetAmount ?? '';
            const savedHours = nextBudgetHours ?? '';
            const savedCostRate = nextDefaultCostRate ?? '';
            const savedHrObj = hrOkrObjectiveId;
            const savedHrKr = hrOkrObjectiveId ? hrOkrKeyResultId : '';
            setName(trimmed);
            setDescription(savedDesc);
            setHrOkrObjectiveId(savedHrObj);
            setHrOkrKeyResultId(savedHrKr);
            setBudgetDraft({
              billingMode: budgetDraft.billingMode,
              budgetCurrency: budgetDraft.budgetCurrency,
              budgetAmount: savedAmount,
              budgetHours: savedHours,
              defaultHourlyCostRate: savedCostRate,
            });
            setBaseline({
              name: trimmed,
              description: savedDesc,
              visibility,
              cyclesEnabled,
              cycleDurationWeeks,
              pointsEnabled,
              billingMode: budgetDraft.billingMode,
              budgetCurrency: budgetDraft.budgetCurrency,
              budgetAmount: savedAmount,
              budgetHours: savedHours,
              defaultHourlyCostRate: savedCostRate,
              hrOkrObjectiveId: savedHrObj,
              hrOkrKeyResultId: savedHrKr,
            });
          }
        }

        for (const mf of dirtyMetaFields) {
          if (!sameOrgAndEpoch()) break;
          const draft = metaState.drafts[mf.id] ?? emptyMetaFieldInputDraft(mf);
          await setMetaFieldValue.mutateAsync({
            originOrg,
            projectId: project.id,
            fieldId: mf.id,
            value: draftToMetaFieldWriteValue(mf, draft),
            idempotencyKey: crypto.randomUUID(),
          });
          anyWriteSucceeded = true;
          metaSavedCount += 1;
          if (mountedRef.current && sameOrgAndEpoch()) {
            setMetaState((prev) => ({
              ...prev,
              baseline: { ...prev.baseline, [mf.id]: draft },
            }));
            setMetaFieldErrors((prev) => ({ ...prev, [mf.id]: null }));
          }
        }

        if (mountedRef.current && sameOrgAndEpoch() && metaSavedCount > 0) {
          toast(t('metaFields.valuesSavedToast'), 'success');
        }
      } finally {
        if (mountedRef.current) setSavingAll(false);
        if (anyWriteSucceeded && sameOrgAndEpoch()) {
          await refreshProjectQueries();
        }
      }
    };
    void runSave().catch(() => undefined);
  };

  return (
    <FormPanel
      testId="project-settings-dialog"
      title={t('modals.editProjectTitle')}
      description={
        <span className="flex flex-wrap items-center gap-2">
          <Badge variant={projectStatusVariant(project.status)}>{t(`status.${project.status}`)}</Badge>
          {project.visibility === 'private' && (
            <Badge variant="secondary" className="gap-1">
              <VisibilityIcon shared={false} className="size-3" />
              {t('visibility.privateBadge')}
            </Badge>
          )}
        </span>
      }
      wide
      noValidate
      formId={formId}
      busy={busy}
      dirty={dirty}
      onClose={() => onOpenChange(false)}
      onSubmit={editable ? saveDetails : undefined}
      footer={(requestClose) => (
        <>
          <Button type="button" variant="outline" disabled={busy} onClick={requestClose}>
            {tc('close')}
          </Button>
          {editable && (
            <Button type="submit" form={formId} loading={busy} data-testid="project-settings-save-btn">
              {t('modals.saveDetails')}
            </Button>
          )}
        </>
      )}
      outside={
        <div className="space-y-4">
          {otherMutationError && <ErrorText>{errorMessage(otherMutationError)}</ErrorText>}

          <div className="grid gap-3 border-t pt-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`settings-status-${project.id}`}>{t('modals.statusLabel')}</Label>
              <NativeSelect
                id={`settings-status-${project.id}`}
                className="w-full [&>select]:min-h-11"
                disabled={!project.canManage || setStatus.isPending}
                value={project.status}
                onChange={(e) =>
                  setStatus.mutate({
                    projectId: project.id,
                    status: e.target.value as ProjectStatus,
                    idempotencyKey: crypto.randomUUID(),
                  })
                }
              >
                {PROJECT_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`status.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`settings-owner-${project.id}`}>{t('modals.ownerLabel')}</Label>
              <NativeSelect
                id={`settings-owner-${project.id}`}
                className="w-full [&>select]:min-h-11"
                disabled={!editable || setOwner.isPending}
                value={project.ownerUserId ?? ''}
                onChange={(e) => {
                  if (!e.target.value) return;
                  setOwner.mutate({
                    projectId: project.id,
                    ownerUserId: e.target.value,
                    idempotencyKey: crypto.randomUUID(),
                  });
                }}
              >
                {project.ownerUserId === null && (
                  <NativeSelectOption value="">{t('modals.ownerFallback')}</NativeSelectOption>
                )}
                {eligibleOwners.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {memberLabel(m)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-2 border-t pt-4">
            <p className="text-xs font-medium text-foreground">
              {t('modals.membersLabel', { count: String(projectMemberCount) })}
            </p>
            {(visibility === 'private' || project.visibility === 'private') && (
              <p className="text-xs text-muted-foreground" data-testid="project-private-members-hint">
                {t('modals.privateMembersHint')}
              </p>
            )}
            <ul className="max-h-48 divide-y overflow-y-auto rounded-lg border">
              {members.map((m) => {
                const adding = addMember.isPending && addMember.variables?.userId === m.userId;
                const removing = removeMember.isPending && removeMember.variables?.userId === m.userId;
                const isProjectOwner = project.ownerUserId !== null && m.userId === project.ownerUserId;
                return (
                  <li key={m.userId} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">{memberLabel(m)}</p>
                      <p className="text-xs text-muted-foreground">
                        {isProjectOwner
                          ? t('modals.memberOwnerHint')
                          : m.onProject
                            ? t('modals.memberInProject')
                            : t('modals.memberNotInProject')}
                      </p>
                    </div>
                    {editable &&
                      (m.onProject ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 shrink-0"
                          disabled={isProjectOwner}
                          loading={removing}
                          onClick={() =>
                            removeMember.mutate({
                              projectId: project.id,
                              userId: m.userId,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {t('modals.memberRemoveLabel')}
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 shrink-0"
                          loading={adding}
                          onClick={() =>
                            addMember.mutate({
                              projectId: project.id,
                              userId: m.userId,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {t('modals.memberAddLabel')}
                        </Button>
                      ))}
                  </li>
                );
              })}
            </ul>
          </div>

          {project.canManage && project.status !== 'archived' && (
            <div className="flex items-center justify-between border-t pt-4">
              <ConfirmDialog
                destructive
                title={t('modals.archiveConfirmTitle')}
                description={t('modals.archiveConfirmDesc')}
                confirm={t('modals.archiveConfirmBtn')}
                onConfirm={() =>
                  archive.mutate({
                    projectId: project.id,
                    idempotencyKey: crypto.randomUUID(),
                  })
                }
                render={<Button type="button" variant="outline" size="sm" loading={archive.isPending} />}
              >
                <ProjectIcon name="archive" />
                {t('modals.archiveBtn')}
              </ConfirmDialog>
            </div>
          )}
        </div>
      }
    >
      {(update.error ?? setMetaFieldValue.error) && (
        <ErrorText>{errorMessage(update.error ?? setMetaFieldValue.error)}</ErrorText>
      )}
      <div className="space-y-1.5">
        <Label htmlFor={nameField.id}>{t('modals.nameLabel')}</Label>
        <Input
          {...nameField}
          autoFocus={editable}
          disabled={!editable}
          maxLength={200}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            if (nameError && e.target.value.trim()) setNameError(false);
          }}
        />
        <FieldError id={nameField.id}>{nameError ? t('errors.nameRequired') : null}</FieldError>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`settings-desc-${project.id}`}>{t('modals.descLabel')}</Label>
        <Textarea
          id={`settings-desc-${project.id}`}
          rows={2}
          disabled={!editable}
          maxLength={2000}
          placeholder={t('modals.descPlaceholder')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </div>
      <ProjectVisibilityField
        id={`settings-visibility-${project.id}`}
        value={visibility}
        onChange={setVisibility}
        disabled={!editable || update.isPending}
      />
      <ProjectHrOkrField
        idPrefix={`settings-project-${project.id}`}
        orgSlug={resolvedSlug}
        objectiveId={hrOkrObjectiveId}
        keyResultId={hrOkrKeyResultId}
        currentAlignment={project.hrAlignment ?? detailQuery.data?.hrAlignment ?? null}
        disabled={!editable || busy}
        testIdPrefix="settings-project-hr-okr"
        onChange={({ objectiveId, keyResultId }) => {
          setHrOkrObjectiveId(objectiveId);
          setHrOkrKeyResultId(keyResultId);
        }}
      />
      <div className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
        <p className="text-xs font-semibold text-foreground">{t('cycles.settingsHeading')}</p>
        <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-foreground">
          <Checkbox
            checked={cyclesEnabled}
            disabled={!editable}
            onCheckedChange={(checked) => setCyclesEnabled(checked === true)}
            data-testid="settings-cycles-enabled"
          />
          <span className="space-y-0.5">
            <span className="block font-medium">{t('cycles.enableCyclesLabel')}</span>
            <span className="block text-xs text-muted-foreground">{t('cycles.enableCyclesHint')}</span>
          </span>
        </label>
        {cyclesEnabled && (
          <div className="space-y-1.5 pl-6">
            <Label htmlFor={`settings-cycle-weeks-${project.id}`}>{t('cycles.durationWeeksLabel')}</Label>
            <NativeSelect
              id={`settings-cycle-weeks-${project.id}`}
              className="w-full max-md:[&>select]:min-h-11"
              disabled={!editable}
              value={String(cycleDurationWeeks)}
              onChange={(e) => setCycleDurationWeeks(Number(e.target.value))}
            >
              {Array.from(
                { length: PROJECT_CYCLE_DURATION_WEEKS_MAX - PROJECT_CYCLE_DURATION_WEEKS_MIN + 1 },
                (_, i) => PROJECT_CYCLE_DURATION_WEEKS_MIN + i,
              ).map((w) => (
                <NativeSelectOption key={w} value={String(w)}>
                  {w === 1 ? t('cycles.weekSingleOption') : t('cycles.weeksOption', { weeks: w })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <label className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-foreground">
          <Checkbox
            checked={pointsEnabled}
            disabled={!editable}
            onCheckedChange={(checked) => setPointsEnabled(checked === true)}
            data-testid="settings-points-enabled"
          />
          <span className="space-y-0.5">
            <span className="block font-medium">{t('cycles.enablePointsLabel')}</span>
            <span className="block text-xs text-muted-foreground">{t('cycles.enablePointsHint')}</span>
          </span>
        </label>
      </div>
      <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="settings-budget-section">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('budget.sectionTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('budget.optionalHint')}</p>
          </div>
          {!budgetExpanded && editable && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0 sm:min-h-9"
              onClick={() => setBudgetExpanded(true)}
              data-testid="settings-budget-expand-btn"
            >
              {t('budget.configureBtn')}
            </Button>
          )}
        </div>
        {budgetExpanded && (
          <div className="space-y-2">
            <ProjectBudgetFields
              idPrefix={`settings-budget-${project.id}`}
              draft={budgetDraft}
              disabled={!editable || update.isPending}
              amountError={budgetAmountError}
              hoursError={budgetHoursError}
              costRateError={budgetCostRateError}
              onChange={(next) => {
                setBudgetDraft(next);
                if (budgetAmountError && isValidBudgetAmountInput(next.budgetAmount)) setBudgetAmountError(false);
                if (budgetHoursError && isValidBudgetHoursInput(next.budgetHours)) setBudgetHoursError(false);
                if (budgetCostRateError && isValidBudgetCostRateInput(next.defaultHourlyCostRate ?? '')) {
                  setBudgetCostRateError(false);
                }
              }}
            />
            {editable && (budgetDraft.billingMode !== '' || budgetDraft.budgetAmount.trim() !== '' || budgetDraft.budgetHours.trim() !== '') && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 text-xs text-destructive sm:min-h-8"
                onClick={() => {
                  setBudgetDraft({
                    billingMode: '',
                    budgetCurrency: budgetDraft.budgetCurrency,
                    budgetAmount: '',
                    budgetHours: '',
                    defaultHourlyCostRate: budgetDraft.defaultHourlyCostRate ?? '',
                  });
                  setBudgetAmountError(false);
                  setBudgetHoursError(false);
                }}
              >
                {t('budget.clearBtn')}
              </Button>
            )}
          </div>
        )}
      </div>
      {needsMetaQuery &&
        detailQuery.error &&
        (!(detailQuery.error instanceof Error) || detailQuery.error.message !== 'Stale org context') && (
          <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
        )}
      {activeMetaFields.length > 0 && (
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="project-settings-meta-fields-section"
        >
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('metaFields.projectSettingsHeading')}</p>
            <p className="text-xs text-muted-foreground">
              {editable ? t('metaFields.projectSettingsHint') : t('metaFields.projectSettingsReadOnlyHint')}
            </p>
          </div>
          <div className="space-y-3">
            {activeMetaFields.map((mf) => (
              <ProjectMetaFieldTypedControl
                key={mf.id}
                idPrefix={`settings-meta-${project.id}`}
                field={mf}
                draft={metaState.drafts[mf.id] ?? emptyMetaFieldInputDraft(mf)}
                disabled={!editable || busy}
                errorKind={metaFieldErrors[mf.id] ?? null}
                onChange={(nextDraft) => {
                  setMetaState((prev) => ({
                    ...prev,
                    drafts: { ...prev.drafts, [mf.id]: nextDraft },
                  }));
                  setMetaFieldErrors((prev) => ({ ...prev, [mf.id]: null }));
                }}
              />
            ))}
          </div>
        </div>
      )}
      {onOpenCustomFields && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('customFields.heading')}</p>
            <p className="text-xs text-muted-foreground">{t('customFields.settingsHint')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenCustomFields}
            className="min-h-11 shrink-0 sm:min-h-9"
            data-testid="open-custom-fields-settings-button"
          >
            <ProjectIcon name="tag" className="size-3.5" />
            <span>{t('customFields.manageButton')}</span>
          </Button>
        </div>
      )}
      {onOpenAutomations && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('automations.heading')}</p>
            <p className="text-xs text-muted-foreground">{t('automations.settingsHint')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenAutomations}
            className="min-h-11 shrink-0 sm:min-h-9"
            data-testid="open-automations-settings-button"
          >
            <ProjectIcon name="repeat" className="size-3.5" />
            <span>{t('automations.manageButton')}</span>
          </Button>
        </div>
      )}
      {canConfigureGithub && onOpenGithubSettings && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('github.settingsTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('github.settingsSubtitle')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenGithubSettings}
            className="min-h-11 shrink-0 sm:min-h-9"
            data-testid="open-github-settings-button"
          >
            <ProjectIcon name="link" className="size-3.5" />
            <span>{t('github.openSettingsBtn')}</span>
          </Button>
        </div>
      )}
    </FormPanel>
  );
}
