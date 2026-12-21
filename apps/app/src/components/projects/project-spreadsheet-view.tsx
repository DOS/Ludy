// SPDX-License-Identifier: AGPL-3.0-only
// Plane/Linear/Airtable-style Project Spreadsheet (Table) view with inline cell & custom-field editing,
// column visibility picker, sorting, grouping, bulk selection, quick-add row, and decimal.js footer rollups
// (Wave 19C Slice 2, #8919, Refs #8915).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_STORY_POINTS_MAX,
  PROJECT_TASK_STORY_POINTS_MIN,
  type ProjectColumn,
  type ProjectCustomField,
  type ProjectCustomFieldWriteValue,
  type ProjectCycle,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskCard,
  type ProjectTaskCustomFieldValue,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type MutableRefObject,
} from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import type { TaskStatus } from '../../lib/agents.ts';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import type { TaskGroupSeedPatch } from '../../lib/project-board-grouping.ts';
import {
  applyOptimisticTaskCustomFieldPatch,
  applyOptimisticTaskFieldPatch,
  applyOptimisticTaskLabelPatch,
  captureCurrentOrg,
  commitOptimisticTaskFieldBaseline,
  finishOptimisticTaskFieldPatch,
  invalidateClientProjectQueries,
  isOptimisticTaskPending,
  isSameProjectOrgEpoch,
  readLatestTaskRevision,
  rollbackOptimisticTaskFieldPatch,
  serializeTaskMutation,
  updateOptimisticTaskRevision,
  type OptimisticFieldContext,
} from '../../lib/project-optimistic.ts';
import {
  DEFAULT_PROJECT_DISPLAY_PREFS,
  useCollapsedListGroups,
  type ProjectDisplayPrefs,
} from '../../lib/project-display-prefs.ts';
import {
  SPREADSHEET_BUILTIN_COLUMN_LABEL_KEYS,
  buildSpreadsheetColumns,
  buildSpreadsheetGroups,
  computeSpreadsheetRollups,
  hasCustomSpreadsheetColumnVisibility,
  isSpreadsheetCellNavBlocked,
  isSpreadsheetColumnVisible,
  resolveSpreadsheetGridMove,
  resolveVisibleSpreadsheetColumns,
  toggleSpreadsheetSort,
  useSpreadsheetColumnPrefs,
  type SpreadsheetColumnDef,
  type SpreadsheetSortState,
} from '../../lib/project-spreadsheet.ts';
import {
  COLUMN_COLOR_DOT_CLASS,
  ISSUE_TYPE_BADGE_VARIANT,
  ISSUE_TYPE_ICON_NAME,
  PROJECT_BOARD_COLUMNS,
  PROJECT_LABEL_SWATCH,
  PROJECT_LABEL_TONE,
  resolveBoardColumnId,
} from '../../lib/projects.ts';
import { taskTitleHidden, taskTitleText } from '../../lib/task-title.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import type { BoardColumnStatus } from '../project-board.tsx';
import {
  ProjectCustomFieldTypedControl,
  draftFromTaskCustomFieldValue,
  draftToCustomFieldWriteValue,
  formatCustomFieldMoneyDisplay,
  formatCustomFieldValueText,
  validateCustomFieldDraft,
  type CustomFieldInputDraft,
} from '../project-custom-fields-dialog.tsx';
import { shouldConfirmBlockedStatusMove } from '../project-dependencies.tsx';
import {
  InlineAssigneeEditor,
  InlineDueDateEditor,
  InlineMilestoneEditor,
  InlinePriorityEditor,
} from '../project-inline-meta-editors.tsx';
import { refreshProjectQueries, seatOptionLabel } from '../project-task-dialog.tsx';
import { taskRevisionPrecondition } from '../task-checklist.tsx';
import { Empty, ErrorText } from '../ui.tsx';

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  todo: 'bg-muted-foreground/50',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/30',
};

export interface ProjectSpreadsheetViewProps {
  slug: string;
  projectId: string;
  tasks: readonly ProjectTaskCard[];
  seats: readonly ProjectSeat[];
  columns?: readonly ProjectColumn[] | undefined;
  labels?: readonly ProjectLabel[] | undefined;
  milestones?: readonly ProjectMilestone[] | undefined;
  cycles?: readonly ProjectCycle[] | undefined;
  customFields?: readonly ProjectCustomField[] | undefined;
  displayPrefs?: ProjectDisplayPrefs | undefined;
  canEdit: boolean;
  includeCancelled: boolean;
  creatingTask: boolean;
  cyclesEnabled?: boolean | undefined;
  pointsEnabled?: boolean | undefined;
  selectedTaskIds?: readonly string[] | undefined;
  activeTaskId?: string | null | undefined;
  visibleTaskIdsRef?: MutableRefObject<readonly string[]> | undefined;
  hideTopBar?: boolean | undefined;
  onToggleTaskSelect?:
    | ((taskId: string, opts: { shiftKey: boolean; orderedIds: readonly string[] }) => void)
    | undefined;
  onSelectAllTasks?: ((taskIds: readonly string[]) => void) | undefined;
  onMoveStatus: (taskId: string, nextStatus: TaskStatus) => void;
  onMoveColumn?: ((taskId: string, column: ProjectColumn) => void) | undefined;
  onSetTaskCycle?: ((taskId: string, cycleId: string | null) => void) | undefined;
  onSetTaskPoints?: ((taskId: string, storyPoints: number | null) => void) | undefined;
  onCreateTask: (
    input: {
      title: string;
      assigneePositionId: string | null;
      status?: BoardColumnStatus;
      columnId?: string;
      priority?: ProjectTaskPriority;
      issueType?: ProjectTaskIssueType;
      milestoneId?: string | null;
    },
    done: () => void,
  ) => void;
  onEditTask: (task: ProjectTaskCard) => void;
  // Optional callbacks for deterministic unit/DOM testing of inline cell saves.
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
  onPrioritySaved?: ((taskId: string, priority: ProjectTaskPriority) => void) | undefined;
  onIssueTypeSaved?: ((taskId: string, issueType: ProjectTaskIssueType) => void) | undefined;
  onAssigneeSaved?: ((taskId: string, assigneePositionId: string | null) => void) | undefined;
  onDueSaved?: ((taskId: string, due: string | null) => void) | undefined;
  onMilestoneSaved?: ((taskId: string, milestoneId: string | null) => void) | undefined;
  onCustomFieldSaved?:
    | ((taskId: string, fieldId: string, value: ProjectCustomFieldWriteValue | null) => void)
    | undefined;
}

function InlineSpreadsheetTitleCell({
  projectId,
  task,
  canEdit,
  onEditTask,
  onTitleSaved,
}: {
  projectId: string;
  task: ProjectTaskCard;
  canEdit: boolean;
  onEditTask: (task: ProjectTaskCard) => void;
  onTitleSaved?: ((taskId: string, title: string) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(task.title);
  const skipBlurRef = useRef(false);
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;
  const displayTitle = taskTitleText(task);
  const hiddenWarning = editing ? taskTitleHidden({ title: draft, tainted: task.tainted }) : null;

  type TitleUpdatePayload = {
    id: string;
    title: string;
    expectedRevision?: number | undefined;
    idempotencyKey: string;
  };
  type TitleUpdateVars = {
    taskId: string;
    projectId: string;
    title: string;
    fallbackRevision?: number | undefined;
    idempotencyKey: string;
    originOrg: string | null;
    originEpoch: number;
  };
  type TaskUpdateResult = { revision?: number | undefined };

  const baseUpdateTask = orpc.tasks.update.mutationOptions();
  const updateTitle = useMutation<TaskUpdateResult | undefined, unknown, TitleUpdateVars, OptimisticFieldContext>({
    ...(baseUpdateTask.mutationKey ? { mutationKey: baseUpdateTask.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.taskId, async () => {
        if (!isSameProjectOrgEpoch(activeQueryClient, vars)) return undefined;
        const latestRev = readLatestTaskRevision(
          activeQueryClient,
          vars.taskId,
          vars.fallbackRevision,
          vars.projectId,
          vars.originOrg,
        );
        const payload: TitleUpdatePayload = {
          id: vars.taskId,
          title: vars.title,
          ...taskRevisionPrecondition(latestRev),
          idempotencyKey: vars.idempotencyKey,
        };
        if (typeof baseUpdateTask.mutationFn === 'function') {
          return (baseUpdateTask.mutationFn as unknown as (v: TitleUpdatePayload) => Promise<TaskUpdateResult>)(
            payload,
          );
        }
        return orpc.tasks.update.call(payload);
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.taskId,
        projectId: vars.projectId,
        field: 'title',
        patch: { title: vars.title },
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
      }),
    onSuccess: (res, vars, ctx) => {
      if (!isSameProjectOrgEpoch(activeQueryClient, vars) || !isSameProjectOrgEpoch(activeQueryClient, ctx)) {
        return;
      }
      if (typeof res?.revision === 'number') {
        updateOptimisticTaskRevision(activeQueryClient, vars.taskId, res.revision, vars.projectId, vars.originOrg);
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, { title: vars.title });
    },
    onError: (err, vars, ctx) => {
      if (!isSameProjectOrgEpoch(activeQueryClient, vars) || !isSameProjectOrgEpoch(activeQueryClient, ctx)) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(
          activeQueryClient,
          refreshProjectQueries,
          vars.originOrg,
          vars.originEpoch,
        );
      });
    },
  });

  useEffect(() => {
    if (!editing) setDraft(task.title);
  }, [editing, task.title]);

  const commit = () => {
    const trimmed = draft.trim();
    setEditing(false);
    if (!trimmed || trimmed === task.title || isOptimisticTaskPending(activeQueryClient, task.id)) {
      setDraft(task.title);
      return;
    }
    if (onTitleSaved) {
      onTitleSaved(task.id, trimmed);
      return;
    }
    updateTitle.mutate({
      taskId: task.id,
      projectId,
      title: trimmed,
      fallbackRevision: task.revision,
      idempotencyKey: crypto.randomUUID(),
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(activeQueryClient),
    });
  };

  if (editing && editable) {
    return (
      <div className="min-w-0 space-y-1">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            skipBlurRef.current = true;
            commit();
          }}
        >
          <Input
            type="text"
            autoFocus
            value={draft}
            aria-label={t('spreadsheet.editTitleAria', { title: displayTitle })}
            data-testid={`spreadsheet-title-input-${task.id}`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                skipBlurRef.current = true;
                setDraft(task.title);
                setEditing(false);
              }
            }}
            onBlur={() => {
              if (skipBlurRef.current) {
                skipBlurRef.current = false;
                return;
              }
              commit();
            }}
            className="h-11 text-xs md:h-7"
          />
        </form>
        {hiddenWarning && (
          <p className="truncate text-xs text-warning" data-testid={`spreadsheet-title-hidden-${task.id}`}>
            {hiddenWarning}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 items-center justify-between gap-1">
      {editable ? (
        <button
          type="button"
          onClick={() => {
            setDraft(task.title);
            setEditing(true);
          }}
          aria-label={t('spreadsheet.editTitleAria', { title: displayTitle })}
          data-testid={`spreadsheet-title-trigger-${task.id}`}
          className="inline-flex min-h-11 min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
        >
          <span className="truncate">{displayTitle}</span>
          {task.tainted && (
            <Badge variant="outline" className="h-4.5 shrink-0 px-1 text-xs">
              AI
            </Badge>
          )}
        </button>
      ) : (
        <span
          data-testid={`spreadsheet-title-text-${task.id}`}
          className="inline-flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-xs font-medium text-foreground"
        >
          <span className="truncate">{displayTitle}</span>
          {task.tainted && (
            <Badge variant="outline" className="h-4.5 shrink-0 px-1 text-xs">
              AI
            </Badge>
          )}
          {task.checkedOut && (
            <Badge variant="secondary" className="h-4.5 shrink-0 px-1 text-xs" data-testid={`spreadsheet-checked-out-${task.id}`}>
              {t('spreadsheet.checkedOutBadge')}
            </Badge>
          )}
        </span>
      )}
      <button
        type="button"
        disabled={pendingCreate}
        onClick={(e) => {
          e.stopPropagation();
          if (!pendingCreate) onEditTask(task);
        }}
        aria-label={t('spreadsheet.openTaskAria', { title: displayTitle })}
        data-testid={`spreadsheet-open-task-${task.id}`}
        className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:min-h-6 md:min-w-6"
      >
        <ProjectIcon name="edit" className="size-3.5" />
      </button>
    </div>
  );
}

function InlineSpreadsheetStatusCell({
  task,
  columns,
  canEdit,
  includeCancelled,
  onRequestChange,
}: {
  task: ProjectTaskCard;
  columns: readonly ProjectColumn[];
  canEdit: boolean;
  includeCancelled: boolean;
  onRequestChange: (task: ProjectTaskCard, nextStatus: TaskStatus, column?: ProjectColumn) => void;
}) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const hasCustomCols = columns.length > 0;
  const resolvedColId = hasCustomCols ? resolveBoardColumnId(columns, task) : null;
  const currentColumn = resolvedColId ? columns.find((c) => c.id === resolvedColId) : undefined;
  const currentLabel = currentColumn ? currentColumn.name : tt(`status.${task.status}`);
  const currentDotClass = currentColumn
    ? COLUMN_COLOR_DOT_CLASS[currentColumn.color]
    : STATUS_DOT_CLASS[task.status];
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;

  if (!editable) {
    return (
      <span
        data-testid={`spreadsheet-status-value-${task.id}`}
        className="inline-flex items-center gap-1.5 text-xs text-foreground"
      >
        <span className={cn('size-2 shrink-0 rounded-full', currentDotClass)} aria-hidden="true" />
        <span className="truncate">{currentLabel}</span>
      </span>
    );
  }

  const canonicalStatuses: TaskStatus[] = includeCancelled
    ? [...PROJECT_BOARD_COLUMNS, 'cancelled']
    : [...PROJECT_BOARD_COLUMNS];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid={`spreadsheet-status-cell-${task.id}`}
        aria-label={t('spreadsheet.editStatusAria', { value: currentLabel })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="inline-flex min-h-11 max-w-40 items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
          />
        }
      >
        <span className={cn('size-2 shrink-0 rounded-full', currentDotClass)} aria-hidden="true" />
        <span className="truncate">{currentLabel}</span>
      </PopoverTrigger>
      <PopoverContent
        data-testid={`spreadsheet-status-popover-${task.id}`}
        aria-label={t('spreadsheet.columns.status')}
        align="start"
        className="w-48 p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('spreadsheet.columns.status')}>
          {hasCustomCols ? (
            <>
              {columns.map((col) => {
                const active = resolvedColId === col.id;
                return (
                  <button
                    key={col.id}
                    type="button"
                    aria-pressed={active}
                    data-status={col.taskStatus}
                    data-testid={`spreadsheet-status-option-col-${col.id}`}
                    onClick={() => {
                      setOpen(false);
                      if (!active) onRequestChange(task, col.taskStatus, col);
                    }}
                    className={cn(
                      'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                      active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                    )}
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn('size-2 shrink-0 rounded-full', COLUMN_COLOR_DOT_CLASS[col.color])}
                        aria-hidden="true"
                      />
                      <span className="truncate">{col.name}</span>
                    </span>
                    {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                  </button>
                );
              })}
              {includeCancelled && (
                <button
                  type="button"
                  aria-pressed={task.status === 'cancelled'}
                  data-status="cancelled"
                  data-testid="spreadsheet-status-option-cancelled"
                  onClick={() => {
                    setOpen(false);
                    if (task.status !== 'cancelled') onRequestChange(task, 'cancelled');
                  }}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    task.status === 'cancelled'
                      ? 'bg-primary/10 font-medium text-primary'
                      : 'text-foreground hover:bg-muted',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS.cancelled)} aria-hidden="true" />
                    <span className="truncate">{tt('status.cancelled')}</span>
                  </span>
                  {task.status === 'cancelled' && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                </button>
              )}
            </>
          ) : (
            canonicalStatuses.map((status) => {
              const active = task.status === status;
              return (
                <button
                  key={status}
                  type="button"
                  aria-pressed={active}
                  data-status={status}
                  data-testid={`spreadsheet-status-option-${status}`}
                  onClick={() => {
                    setOpen(false);
                    if (!active) onRequestChange(task, status);
                  }}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5">
                    <span className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS[status])} aria-hidden="true" />
                    <span className="truncate">{tt(`status.${status}`)}</span>
                  </span>
                  {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
                </button>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InlineSpreadsheetIssueTypeCell({
  task,
  projectId,
  canEdit,
  onIssueTypeSaved,
}: {
  task: ProjectTaskCard;
  projectId: string;
  canEdit: boolean;
  onIssueTypeSaved?: ((taskId: string, issueType: ProjectTaskIssueType) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const current: ProjectTaskIssueType = task.issueType ?? 'task';
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;
  const label = t(`softwareMeta.issueTypes.${current}`);

  type IssueTypePayload = {
    projectId: string;
    taskId: string;
    issueType: ProjectTaskIssueType;
    idempotencyKey: string;
  };
  type IssueTypeVars = {
    payload: IssueTypePayload;
    originOrg: string | null;
    originEpoch: number;
  };
  const baseSetMetadata = orpc.projects.task.setMetadata.mutationOptions();
  const setMetadata = useMutation<unknown, unknown, IssueTypeVars, OptimisticFieldContext>({
    ...(baseSetMetadata.mutationKey ? { mutationKey: baseSetMetadata.mutationKey } : {}),
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, vars.payload.taskId, async () => {
        if (!isSameProjectOrgEpoch(activeQueryClient, vars)) return undefined;
        if (typeof baseSetMetadata.mutationFn === 'function') {
          return (baseSetMetadata.mutationFn as unknown as (v: IssueTypePayload) => Promise<unknown>)(vars.payload);
        }
        return orpc.projects.task.setMetadata.call(vars.payload);
      }),
    onMutate: (vars) =>
      applyOptimisticTaskFieldPatch(activeQueryClient, {
        taskId: vars.payload.taskId,
        projectId: vars.payload.projectId,
        field: 'issueType',
        patch: { issueType: vars.payload.issueType },
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
      }),
    onSuccess: (_data, vars, ctx) => {
      if (!isSameProjectOrgEpoch(activeQueryClient, vars) || !isSameProjectOrgEpoch(activeQueryClient, ctx)) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx, { issueType: vars.payload.issueType });
    },
    onError: (err, vars, ctx) => {
      if (!isSameProjectOrgEpoch(activeQueryClient, vars) || !isSameProjectOrgEpoch(activeQueryClient, ctx)) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        invalidateClientProjectQueries(
          activeQueryClient,
          refreshProjectQueries,
          vars.originOrg,
          vars.originEpoch,
        );
      });
    },
  });

  const renderBadge = () =>
    current === 'task' ? (
      <span className="text-xs text-muted-foreground">{label}</span>
    ) : (
      <Badge variant={ISSUE_TYPE_BADGE_VARIANT[current]} className="h-5 gap-1 px-1.5 text-xs">
        <ProjectIcon name={ISSUE_TYPE_ICON_NAME[current]} className="size-3" />
        <span>{label}</span>
      </Badge>
    );

  if (!editable) {
    return <span data-testid={`spreadsheet-issue-type-value-${task.id}`}>{renderBadge()}</span>;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid={`spreadsheet-issue-type-cell-${task.id}`}
        aria-label={t('spreadsheet.editIssueTypeAria', { value: label })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-md px-1.5 text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-7"
          />
        }
      >
        {renderBadge()}
      </PopoverTrigger>
      <PopoverContent
        data-testid={`spreadsheet-issue-type-popover-${task.id}`}
        aria-label={t('softwareMeta.issueTypeLabel')}
        align="start"
        className="w-44 p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('softwareMeta.issueTypeLabel')}>
          {PROJECT_TASK_ISSUE_TYPES.map((kind) => {
            const active = kind === current;
            return (
              <button
                key={kind}
                type="button"
                aria-pressed={active}
                data-testid={`spreadsheet-issue-type-option-${kind}`}
                onClick={() => {
                  setOpen(false);
                  if (active || isOptimisticTaskPending(activeQueryClient, task.id)) return;
                  if (onIssueTypeSaved) {
                    onIssueTypeSaved(task.id, kind);
                    return;
                  }
                  setMetadata.mutate({
                    payload: {
                      projectId,
                      taskId: task.id,
                      issueType: kind,
                      idempotencyKey: crypto.randomUUID(),
                    },
                    originOrg: captureCurrentOrg(),
                    originEpoch: getCacheEpoch(activeQueryClient),
                  });
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  {kind !== 'task' && <ProjectIcon name={ISSUE_TYPE_ICON_NAME[kind]} className="size-3.5 shrink-0" />}
                  <span>{t(`softwareMeta.issueTypes.${kind}`)}</span>
                </span>
                {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InlineSpreadsheetCycleCell({
  task,
  cycles,
  cyclesEnabled,
  canEdit,
  onSetTaskCycle,
}: {
  task: ProjectTaskCard;
  cycles: readonly ProjectCycle[];
  cyclesEnabled: boolean;
  canEdit: boolean;
  onSetTaskCycle?: ((taskId: string, cycleId: string | null) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const [open, setOpen] = useState(false);

  const currentCycle = task.cycleId ? cycles.find((c) => c.id === task.cycleId) : undefined;
  const currentLabel = currentCycle ? `#${currentCycle.number} ${currentCycle.name}` : t('spreadsheet.emptyCell');
  const selectableCycles = cycles.filter((c) => c.status !== 'completed' || c.id === task.cycleId);
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable =
    cyclesEnabled &&
    canEdit &&
    !task.checkedOut &&
    !pendingCreate &&
    onSetTaskCycle !== undefined &&
    selectableCycles.length > 0;

  if (!editable) {
    return (
      <span className="truncate text-xs text-muted-foreground" data-testid={`spreadsheet-cycle-value-${task.id}`}>
        {currentLabel}
      </span>
    );
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid={`spreadsheet-cycle-cell-${task.id}`}
        aria-label={t('spreadsheet.editCycleAria', { value: currentLabel })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="inline-flex min-h-11 max-w-40 items-center rounded-md px-1.5 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
          />
        }
      >
        <span className={cn('truncate', !currentCycle && 'text-muted-foreground')}>{currentLabel}</span>
      </PopoverTrigger>
      <PopoverContent
        data-testid={`spreadsheet-cycle-popover-${task.id}`}
        aria-label={t('spreadsheet.columns.cycle')}
        align="start"
        className="max-h-64 w-52 overflow-y-auto p-1"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-0.5" role="group" aria-label={t('spreadsheet.columns.cycle')}>
          <button
            type="button"
            aria-pressed={!task.cycleId}
            data-testid="spreadsheet-cycle-option-none"
            onClick={() => {
              setOpen(false);
              if (task.cycleId) onSetTaskCycle(task.id, null);
            }}
            className={cn(
              'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              !task.cycleId ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
            )}
          >
            <span className="truncate">{t('spreadsheet.cycleNone')}</span>
            {!task.cycleId && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
          </button>
          {selectableCycles.map((cycle) => {
            const active = task.cycleId === cycle.id;
            return (
              <button
                key={cycle.id}
                type="button"
                aria-pressed={active}
                data-testid={`spreadsheet-cycle-option-${cycle.id}`}
                onClick={() => {
                  setOpen(false);
                  if (!active) onSetTaskCycle(task.id, cycle.id);
                }}
                className={cn(
                  'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  active ? 'bg-primary/10 font-medium text-primary' : 'text-foreground hover:bg-muted',
                )}
              >
                <span className="truncate">{`#${cycle.number} ${cycle.name}`}</span>
                {active && <ProjectIcon name="check" className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InlineSpreadsheetPointsCell({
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
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [invalid, setInvalid] = useState(false);

  const hasPoints = task.storyPoints !== null && task.storyPoints !== undefined;
  const display = hasPoints ? String(task.storyPoints) : t('spreadsheet.emptyCell');
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = pointsEnabled && canEdit && !task.checkedOut && !pendingCreate && onSetTaskPoints !== undefined;

  if (!editable) {
    return (
      <span className="tabular-nums text-xs text-muted-foreground" data-testid={`spreadsheet-points-value-${task.id}`}>
        {display}
      </span>
    );
  }

  const commit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isOptimisticTaskPending(activeQueryClient, task.id)) {
      setOpen(false);
      return;
    }
    const trimmed = draft.trim();
    if (!trimmed) {
      setInvalid(false);
      setOpen(false);
      onSetTaskPoints(task.id, null);
      return;
    }
    if (!/^\d+$/.test(trimmed)) {
      setInvalid(true);
      return;
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (
      !Number.isInteger(parsed) ||
      parsed < PROJECT_TASK_STORY_POINTS_MIN ||
      parsed > PROJECT_TASK_STORY_POINTS_MAX
    ) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setOpen(false);
    onSetTaskPoints(task.id, parsed);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setDraft(hasPoints ? String(task.storyPoints) : '');
          setInvalid(false);
        }
        setOpen(next);
      }}
    >
      <PopoverTrigger
        data-testid={`spreadsheet-points-cell-${task.id}`}
        aria-label={t('spreadsheet.editPointsAria', { value: display })}
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="inline-flex min-h-11 min-w-10 items-center justify-end rounded-md px-1.5 text-xs tabular-nums text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
          />
        }
      >
        <span className={cn(!hasPoints && 'text-muted-foreground')}>{display}</span>
      </PopoverTrigger>
      <PopoverContent
        data-testid={`spreadsheet-points-popover-${task.id}`}
        aria-label={t('spreadsheet.columns.points')}
        align="end"
        className="w-48 p-3"
        onClick={(e) => e.stopPropagation()}
      >
        <form onSubmit={commit} className="space-y-2" noValidate>
          <Input
            type="text"
            inputMode="numeric"
            value={draft}
            placeholder={`${PROJECT_TASK_STORY_POINTS_MIN}-${PROJECT_TASK_STORY_POINTS_MAX}`}
            aria-label={t('spreadsheet.columns.points')}
            aria-invalid={invalid || undefined}
            data-testid={`spreadsheet-points-input-${task.id}`}
            onChange={(e) => {
              setDraft(e.target.value);
              setInvalid(false);
            }}
            className="h-11 text-xs tabular-nums md:h-8"
          />
          {invalid && <ErrorText>{t('spreadsheet.pointsInvalid', { min: String(PROJECT_TASK_STORY_POINTS_MIN), max: String(PROJECT_TASK_STORY_POINTS_MAX) })}</ErrorText>}
          <div className="flex items-center justify-between gap-2">
            {hasPoints && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 text-xs md:min-h-7"
                onClick={() => {
                  setOpen(false);
                  onSetTaskPoints(task.id, null);
                }}
              >
                {t('spreadsheet.clearPoints')}
              </Button>
            )}
            <Button type="submit" size="sm" className="ml-auto min-h-11 text-xs md:min-h-7">
              {t('inlineMeta.saveDue')}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

function InlineSpreadsheetLabelsCell({
  slug,
  projectId,
  task,
  labels,
  canEdit,
}: {
  slug: string;
  projectId: string;
  task: ProjectTaskCard;
  labels: readonly ProjectLabel[];
  canEdit: boolean;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const [open, setOpen] = useState(false);
  const taskLabels = task.labels ?? [];
  const taskLabelIds = new Set(taskLabels.map((l) => l.id));
  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate && labels.length > 0;

  type ToggleLabelVars = {
    label: ProjectLabel;
    present: boolean;
    originOrg: string | null;
    originEpoch: number;
    originSlug: string;
  };
  const toggleLabel = useMutation<unknown, unknown, ToggleLabelVars, OptimisticFieldContext>({
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, task.id, async () => {
        if (!isSameProjectOrgEpoch(activeQueryClient, vars) || activeSlugRef.current !== vars.originSlug) {
          return undefined;
        }
        return clientForOrg(vars.originSlug).projects.task.bulkUpdate({
          projectId,
          taskIds: [task.id],
          ...(vars.present ? { removeLabelIds: [vars.label.id] } : { addLabelIds: [vars.label.id] }),
          idempotencyKey: crypto.randomUUID(),
        });
      }),
    onMutate: (vars) =>
      applyOptimisticTaskLabelPatch(activeQueryClient, {
        projectId,
        taskId: task.id,
        labelId: vars.label.id,
        label: vars.label,
        action: vars.present ? 'remove' : 'add',
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
      }),
    onSuccess: (_data, vars, ctx) => {
      if (
        !isSameProjectOrgEpoch(activeQueryClient, vars) ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeSlugRef.current !== vars.originSlug
      ) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx);
    },
    onError: (err, vars, ctx) => {
      if (
        !isSameProjectOrgEpoch(activeQueryClient, vars) ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeSlugRef.current !== vars.originSlug
      ) {
        return;
      }
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        if (activeSlugRef.current === vars.originSlug) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            vars.originOrg,
            vars.originEpoch,
          );
        }
      });
    },
  });

  const renderPills = () =>
    taskLabels.length === 0 ? (
      <span className="text-xs text-muted-foreground">{t('spreadsheet.emptyCell')}</span>
    ) : (
      <span className="flex flex-wrap items-center gap-1">
        {taskLabels.slice(0, 3).map((lbl) => (
          <Badge key={lbl.id} variant="outline" className={cn('h-5 gap-1 px-1.5 text-xs', PROJECT_LABEL_TONE[lbl.colorToken])}>
            <span className={cn('size-1.5 rounded-full', PROJECT_LABEL_SWATCH[lbl.colorToken])} aria-hidden="true" />
            <span className="max-w-20 truncate">{lbl.name}</span>
          </Badge>
        ))}
        {taskLabels.length > 3 && (
          <Badge variant="outline" className="h-5 px-1.5 text-xs tabular-nums">
            +{taskLabels.length - 3}
          </Badge>
        )}
      </span>
    );

  if (!editable) {
    return <span data-testid={`spreadsheet-labels-value-${task.id}`}>{renderPills()}</span>;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid={`spreadsheet-labels-cell-${task.id}`}
        aria-label={
          taskLabels.length > 0
            ? `${t('spreadsheet.editLabelsAria')}: ${taskLabels
                .slice(0, 3)
                .map((l) => l.name)
                .join(' ')}`
            : t('spreadsheet.editLabelsAria')
        }
        onClick={(e) => e.stopPropagation()}
        render={
          <button
            type="button"
            className="inline-flex min-h-11 items-center rounded-md px-1.5 text-left transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
          />
        }
      >
        {renderPills()}
      </PopoverTrigger>
      <PopoverContent
        data-testid={`spreadsheet-labels-popover-${task.id}`}
        aria-label={t('spreadsheet.columns.labels')}
        align="start"
        className="max-h-64 w-56 overflow-y-auto p-2"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="space-y-1">
          {labels.map((lbl) => {
            const checked = taskLabelIds.has(lbl.id);
            return (
              <label key={lbl.id} className="flex min-h-11 cursor-pointer items-center gap-2 rounded px-1 text-xs hover:bg-muted/50 md:min-h-7">
                <Checkbox
                  checked={checked}
                  onCheckedChange={() => {
                    if (!isOptimisticTaskPending(activeQueryClient, task.id)) {
                      toggleLabel.mutate({
                        label: lbl,
                        present: checked,
                        originOrg: captureCurrentOrg(),
                        originEpoch: getCacheEpoch(activeQueryClient),
                        originSlug: activeSlugRef.current,
                      });
                    }
                  }}
                />
                <span className={cn('size-2 shrink-0 rounded-full', PROJECT_LABEL_SWATCH[lbl.colorToken])} aria-hidden="true" />
                <span className="truncate">{lbl.name}</span>
              </label>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function InlineSpreadsheetCustomFieldCell({
  slug,
  projectId,
  task,
  field,
  value,
  canEdit,
  formatDate,
  onCustomFieldSaved,
}: {
  slug: string;
  projectId: string;
  task: ProjectTaskCard;
  field: ProjectCustomField;
  value?: ProjectTaskCustomFieldValue | undefined;
  canEdit: boolean;
  formatDate: (iso: string) => string;
  onCustomFieldSaved?:
    | ((taskId: string, fieldId: string, value: ProjectCustomFieldWriteValue | null) => void)
    | undefined;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<CustomFieldInputDraft>(() => draftFromTaskCustomFieldValue(value));
  const [errorKind, setErrorKind] = useState<'url' | 'money' | null>(null);
  const [optimisticBool, setOptimisticBool] = useState<boolean | null>(null);

  useEffect(() => {
    setOptimisticBool(null);
  }, [value?.boolValue]);

  type CustomFieldVars = {
    nextValue: ProjectCustomFieldWriteValue | null;
    originOrg: string | null;
    originEpoch: number;
    originSlug: string;
  };
  const setCustomField = useMutation<unknown, unknown, CustomFieldVars, OptimisticFieldContext>({
    mutationFn: (vars) =>
      serializeTaskMutation(activeQueryClient, task.id, async () => {
        if (!isSameProjectOrgEpoch(activeQueryClient, vars) || activeSlugRef.current !== vars.originSlug) {
          return undefined;
        }
        return clientForOrg(vars.originSlug).projects.task.setCustomField({
          projectId,
          taskId: task.id,
          fieldId: field.id,
          value: vars.nextValue,
          idempotencyKey: crypto.randomUUID(),
        });
      }),
    onMutate: (vars) =>
      applyOptimisticTaskCustomFieldPatch(activeQueryClient, {
        projectId,
        taskId: task.id,
        fieldId: field.id,
        field,
        value: vars.nextValue,
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
      }),
    onSuccess: (_data, vars, ctx) => {
      if (
        !isSameProjectOrgEpoch(activeQueryClient, vars) ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeSlugRef.current !== vars.originSlug
      ) {
        return;
      }
      commitOptimisticTaskFieldBaseline(activeQueryClient, ctx);
    },
    onError: (err, vars, ctx) => {
      if (
        !isSameProjectOrgEpoch(activeQueryClient, vars) ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeSlugRef.current !== vars.originSlug
      ) {
        return;
      }
      setOptimisticBool(null);
      rollbackOptimisticTaskFieldPatch(activeQueryClient, ctx);
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      finishOptimisticTaskFieldPatch(activeQueryClient, ctx, () => {
        if (activeSlugRef.current === vars.originSlug) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            vars.originOrg,
            vars.originEpoch,
          );
        }
      });
    },
  });

  const formatted = value
    ? formatCustomFieldValueText(
        value,
        field,
        {
          boolTrue: t('customFields.boolTrue'),
          boolFalse: t('customFields.boolFalse'),
        },
        formatDate,
      )
    : null;

  const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
  const editable = canEdit && !task.checkedOut && !pendingCreate;
  const titleText = taskTitleText(task);

  if (!editable) {
    if (!formatted) {
      return (
        <span
          className="text-xs text-muted-foreground"
          data-testid={`spreadsheet-cf-value-${task.id}-${field.id}`}
        >
          {t('spreadsheet.emptyCell')}
        </span>
      );
    }
    if (formatted.url) {
      return (
        <a
          href={formatted.url}
          target="_blank"
          rel="noopener noreferrer"
          data-testid={`spreadsheet-cf-value-${task.id}-${field.id}`}
          className="inline-flex min-h-11 max-w-44 items-center truncate rounded text-xs text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
        >
          {formatted.text}
        </a>
      );
    }
    const firstOption = formatted.options?.[0];
    return firstOption ? (
      <Badge
        variant="outline"
        data-testid={`spreadsheet-cf-value-${task.id}-${field.id}`}
        className={cn('h-5 max-w-40 gap-1 px-1.5 text-xs', PROJECT_LABEL_TONE[firstOption.colorToken])}
      >
        <span className={cn('size-1.5 shrink-0 rounded-full', PROJECT_LABEL_SWATCH[firstOption.colorToken])} aria-hidden="true" />
        <span className="truncate">{formatted.text}</span>
      </Badge>
    ) : (
      <span
        data-testid={`spreadsheet-cf-value-${task.id}-${field.id}`}
        className="block max-w-44 truncate text-xs tabular-nums text-foreground"
      >
        {formatted.text}
      </span>
    );
  }

  if (field.fieldType === 'checkbox') {
    const checked = optimisticBool !== null ? optimisticBool : value?.boolValue === true;
    const boolLabel = checked ? t('customFields.boolTrue') : t('customFields.boolFalse');
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={`${field.name}: ${boolLabel} (${titleText})`}
        data-testid={`spreadsheet-cf-cell-${task.id}-${field.id}`}
        onClick={(e) => {
          e.stopPropagation();
          if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
          const next = !checked;
          if (onCustomFieldSaved) {
            onCustomFieldSaved(task.id, field.id, { boolValue: next });
            return;
          }
          setOptimisticBool(next);
          setCustomField.mutate({
            nextValue: { boolValue: next },
            originOrg: captureCurrentOrg(),
            originEpoch: getCacheEpoch(activeQueryClient),
            originSlug: activeSlugRef.current,
          });
        }}
        className="inline-flex min-h-11 items-center gap-1.5 rounded-md px-1.5 text-xs text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
      >
        <span
          aria-hidden="true"
          className={cn(
            'grid size-4 shrink-0 place-items-center rounded border text-xs',
            checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-card text-transparent',
          )}
        >
          ✓
        </span>
        <span className="text-muted-foreground">{boolLabel}</span>
      </button>
    );
  }

  const displayText = formatted ? formatted.text : t('spreadsheet.emptyCell');
  const firstOption = formatted?.options?.[0];

  const handleSave = (e?: FormEvent) => {
    e?.preventDefault();
    if (isOptimisticTaskPending(activeQueryClient, task.id)) return;
    const kindErr = validateCustomFieldDraft(field.fieldType, draft);
    if (kindErr !== null) {
      setErrorKind(kindErr);
      return;
    }
    setErrorKind(null);
    const writeVal = draftToCustomFieldWriteValue(field.fieldType, draft);
    setOpen(false);
    if (onCustomFieldSaved) {
      onCustomFieldSaved(task.id, field.id, writeVal);
      return;
    }
    setCustomField.mutate({
      nextValue: writeVal,
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(activeQueryClient),
      originSlug: activeSlugRef.current,
    });
  };

  return (
    <span className="inline-flex max-w-full items-center gap-1">
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setDraft(draftFromTaskCustomFieldValue(value));
            setErrorKind(null);
            setCustomField.reset();
          }
        }}
      >
        <PopoverTrigger
          data-testid={`spreadsheet-cf-cell-${task.id}-${field.id}`}
          aria-label={`${field.name}: ${displayText} (${titleText})`}
          onClick={(e) => e.stopPropagation()}
          render={
            <button
              type="button"
              className="inline-flex min-h-11 max-w-44 items-center gap-1 rounded-md px-1.5 text-left text-xs transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
            />
          }
        >
          {firstOption ? (
            <Badge
              variant="outline"
              className={cn('h-5 max-w-36 gap-1 px-1.5 text-xs', PROJECT_LABEL_TONE[firstOption.colorToken])}
            >
              <span className={cn('size-1.5 shrink-0 rounded-full', PROJECT_LABEL_SWATCH[firstOption.colorToken])} aria-hidden="true" />
              <span className="truncate">{displayText}</span>
            </Badge>
          ) : (
            <span className={cn('truncate tabular-nums', formatted ? 'text-foreground' : 'text-muted-foreground')}>
              {displayText}
            </span>
          )}
        </PopoverTrigger>
        <PopoverContent
          className="w-72 space-y-2.5"
          align="start"
          data-testid={`spreadsheet-cf-popover-${task.id}-${field.id}`}
          onClick={(e) => e.stopPropagation()}
        >
          <form onSubmit={handleSave} className="space-y-2.5">
            <ProjectCustomFieldTypedControl
              idPrefix={`spreadsheet-${task.id}`}
              field={field}
              draft={draft}
              errorKind={errorKind}
              onChange={(nextDraft) => {
                setDraft(nextDraft);
                setErrorKind(null);
              }}
            />
            {Boolean(setCustomField.error) && <ErrorText>{errorMessage(setCustomField.error)}</ErrorText>}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setOpen(false)}
                className="min-h-11 md:min-h-8"
              >
                {t('customFields.cancelBtn')}
              </Button>
              <Button
                type="submit"
                size="sm"
                data-testid={`spreadsheet-cf-save-${task.id}-${field.id}`}
                className="min-h-11 md:min-h-8"
              >
                {t('customFields.saveBtn')}
              </Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>
      {formatted?.url && (
        <a
          href={formatted.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          aria-label={t('customFields.inlineOpenLinkAria', { field: field.name })}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-link hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
        >
          <ProjectIcon name="link" className="size-3.5" />
        </a>
      )}
    </span>
  );
}

export function ProjectSpreadsheetView({
  slug,
  projectId,
  tasks,
  seats,
  columns = [],
  labels = [],
  milestones = [],
  cycles = [],
  customFields = [],
  displayPrefs = DEFAULT_PROJECT_DISPLAY_PREFS,
  canEdit,
  includeCancelled,
  creatingTask,
  cyclesEnabled = false,
  pointsEnabled = false,
  selectedTaskIds = [],
  activeTaskId = null,
  visibleTaskIdsRef,
  hideTopBar = false,
  onToggleTaskSelect,
  onSelectAllTasks,
  onMoveStatus,
  onMoveColumn,
  onSetTaskCycle,
  onSetTaskPoints,
  onCreateTask,
  onEditTask,
  onTitleSaved,
  onPrioritySaved,
  onIssueTypeSaved,
  onAssigneeSaved,
  onDueSaved,
  onMilestoneSaved,
  onCustomFieldSaved,
}: ProjectSpreadsheetViewProps) {
  const t = useTranslations('projects');
  const tt = useTranslations('tasks');
  const f = useFormat();
  const activeQueryClient = useQueryClient();

  const [colVisibility, colVisibilityActions] = useSpreadsheetColumnPrefs(projectId);
  const [collapsedGroupKeys, toggleGroupCollapsed] = useCollapsedListGroups(projectId);
  const [sort, setSort] = useState<SpreadsheetSortState | null>(null);
  const [quickAddTitle, setQuickAddTitle] = useState('');
  const [activeGroupKey, setActiveGroupKey] = useState<string | null>(null);
  const [pendingBlockedMove, setPendingBlockedMove] = useState<{
    task: ProjectTaskCard;
    nextStatus: TaskStatus;
    column?: ProjectColumn | undefined;
  } | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);

  const activeCustomFields = useMemo(
    () => customFields.filter((cf) => cf.archivedAt === null),
    [customFields],
  );
  const allColumns = useMemo(
    () => buildSpreadsheetColumns(activeCustomFields),
    [activeCustomFields],
  );
  const visibleColumns = useMemo(
    () => resolveVisibleSpreadsheetColumns(allColumns, colVisibility),
    [allColumns, colVisibility],
  );
  const hasCustomCols = hasCustomSpreadsheetColumnVisibility(allColumns, colVisibility);

  const assigneeLabelBySeatId = useMemo(
    () =>
      new Map(
        seats.map((seat) => [
          seat.id,
          seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix')),
        ]),
      ),
    [seats, t],
  );
  const cycleNameById = useMemo(
    () => new Map(cycles.map((c) => [c.id, `#${c.number} ${c.name}`])),
    [cycles],
  );

  const { visibleTasks, groups } = useMemo(
    () =>
      buildSpreadsheetGroups(tasks, {
        groupBy: displayPrefs.groupBy,
        showCompleted: displayPrefs.showCompleted,
        includeCancelled,
        showSubIssues: displayPrefs.showSubIssues,
        showEmptyCols: displayPrefs.showEmptyCols,
        groupingContext: {
          seats,
          milestones,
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
            unassigned: t('detail.unassignedSeat'),
            noMilestone: t('softwareMeta.milestoneOptionNone'),
            allTasks: t('display.groupByOptions.none'),
            seatLabel: (seat) => assigneeLabelBySeatId.get(seat.id) ?? seat.title,
          },
        },
        sort,
        sortContext: {
          columns,
          customFields: activeCustomFields,
          assigneeLabelBySeatId,
          cycleNameById,
        },
      }),
    [
      tasks,
      displayPrefs.groupBy,
      displayPrefs.showCompleted,
      displayPrefs.showSubIssues,
      displayPrefs.showEmptyCols,
      includeCancelled,
      seats,
      milestones,
      tt,
      t,
      assigneeLabelBySeatId,
      sort,
      columns,
      activeCustomFields,
      cycleNameById,
    ],
  );

  const isGrouped = displayPrefs.groupBy !== 'none';
  const orderedRenderedTasks = useMemo(() => {
    if (!isGrouped) return visibleTasks;
    const out: ProjectTaskCard[] = [];
    for (const group of groups) {
      if (collapsedGroupKeys.includes(group.key)) continue;
      out.push(...group.tasks);
    }
    return out;
  }, [isGrouped, visibleTasks, groups, collapsedGroupKeys]);

  const orderedTaskIds = useMemo(
    () => orderedRenderedTasks.map((item) => item.id),
    [orderedRenderedTasks],
  );

  useEffect(() => {
    if (visibleTaskIdsRef) {
      visibleTaskIdsRef.current = orderedTaskIds;
    }
  }, [visibleTaskIdsRef, orderedTaskIds]);

  const rollups = useMemo(
    () => computeSpreadsheetRollups(visibleTasks, activeCustomFields),
    [visibleTasks, activeCustomFields],
  );

  const selectedSet = useMemo(() => new Set(selectedTaskIds), [selectedTaskIds]);
  const selectableTaskIds = useMemo(
    () => orderedTaskIds.filter((id) => !isOptimisticTaskPending(activeQueryClient, id)),
    [orderedTaskIds, activeQueryClient, tasks],
  );
  const showSelection = canEdit && onToggleTaskSelect !== undefined;
  const allVisibleSelected =
    selectableTaskIds.length > 0 && selectableTaskIds.every((id) => selectedSet.has(id));
  const someVisibleSelected =
    !allVisibleSelected && selectableTaskIds.some((id) => selectedSet.has(id));

  const editableGroups = useMemo(
    () =>
      groups.filter(
        (g) => !g.readOnly && !(displayPrefs.groupBy === 'status' && g.key === 'cancelled'),
      ),
    [groups, displayPrefs.groupBy],
  );

  const activeQuickAddGroup = useMemo(() => {
    if (!isGrouped) return null;
    if (activeGroupKey) {
      const matched = editableGroups.find((g) => g.key === activeGroupKey);
      if (matched) return matched;
    }
    return editableGroups[0] ?? null;
  }, [isGrouped, activeGroupKey, editableGroups]);

  const handleToggleSelectAll = () => {
    if (!showSelection) return;
    if (onSelectAllTasks) {
      onSelectAllTasks(allVisibleSelected ? [] : selectableTaskIds);
      return;
    }
    if (allVisibleSelected) {
      for (const id of selectableTaskIds) {
        if (selectedSet.has(id)) {
          onToggleTaskSelect(id, { shiftKey: false, orderedIds: selectableTaskIds });
        }
      }
      return;
    }
    for (const id of selectableTaskIds) {
      if (!selectedSet.has(id)) {
        onToggleTaskSelect(id, { shiftKey: false, orderedIds: selectableTaskIds });
      }
    }
  };

  const requestStatusOrColumnChange = (
    task: ProjectTaskCard,
    nextStatus: TaskStatus,
    column?: ProjectColumn,
  ) => {
    if (task.checkedOut || isOptimisticTaskPending(activeQueryClient, task.id)) return;
    if (shouldConfirmBlockedStatusMove(task.status, nextStatus, task.openBlockerCount ?? 0)) {
      setPendingBlockedMove({ task, nextStatus, column });
      return;
    }
    if (column && onMoveColumn) {
      onMoveColumn(task.id, column);
    } else {
      onMoveStatus(task.id, nextStatus);
    }
  };

  const handleQuickAddSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = quickAddTitle.trim();
    if (!trimmed || creatingTask || !canEdit) return;
    const seed: TaskGroupSeedPatch = activeQuickAddGroup?.seedPatch ?? {};
    onCreateTask(
      {
        title: trimmed,
        assigneePositionId: seed.assigneePositionId ?? null,
        status: seed.status ?? 'todo',
        ...(seed.priority ? { priority: seed.priority } : {}),
        ...(seed.issueType ? { issueType: seed.issueType } : {}),
        ...(seed.milestoneId !== undefined ? { milestoneId: seed.milestoneId } : {}),
      },
      () => {
        setQuickAddTitle('');
      },
    );
  };

  const columnLabel = (col: SpreadsheetColumnDef): string => {
    if (col.kind === 'custom' && col.customField) return col.customField.name;
    return t(SPREADSHEET_BUILTIN_COLUMN_LABEL_KEYS[col.builtinId ?? 'title']);
  };

  const totalColSpan = visibleColumns.length + (showSelection ? 1 : 0);
  const gridColCount = totalColSpan;
  const gridRowCount = orderedRenderedTasks.length;

  const handleTableKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (isSpreadsheetCellNavBlocked(event.target)) return;
    const cell = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('[data-grid-row][data-grid-col]');
    if (!cell) return;
    const row = Number.parseInt(cell.dataset.gridRow ?? '', 10);
    const col = Number.parseInt(cell.dataset.gridCol ?? '', 10);
    if (Number.isNaN(row) || Number.isNaN(col)) return;
    const next = resolveSpreadsheetGridMove({ row, col }, event.key, {
      rows: gridRowCount,
      cols: gridColCount,
    });
    if (!next || (next.row === row && next.col === col)) return;
    const targetCell = tableRef.current?.querySelector<HTMLElement>(
      `[data-grid-row="${next.row}"][data-grid-col="${next.col}"]`,
    );
    if (!targetCell) return;
    event.preventDefault();
    const focusable = targetCell.querySelector<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (focusable ?? targetCell).focus();
  };

  const renderCell = (col: SpreadsheetColumnDef, task: ProjectTaskCard) => {
    if (col.kind === 'custom' && col.customField) {
      const val = task.customFields?.find((v) => v.fieldId === col.customField?.id);
      return (
        <InlineSpreadsheetCustomFieldCell
          slug={slug}
          projectId={projectId}
          task={task}
          field={col.customField}
          value={val}
          canEdit={canEdit}
          formatDate={(iso) => f.date(iso)}
          onCustomFieldSaved={onCustomFieldSaved}
        />
      );
    }

    switch (col.builtinId) {
      case 'key':
        return (
          <span className="font-mono text-xs text-muted-foreground tabular-nums">
            {task.taskKey ?? t('spreadsheet.emptyCell')}
          </span>
        );
      case 'title':
        return (
          <InlineSpreadsheetTitleCell
            projectId={projectId}
            task={task}
            canEdit={canEdit}
            onEditTask={onEditTask}
            onTitleSaved={onTitleSaved}
          />
        );
      case 'status':
        return (
          <InlineSpreadsheetStatusCell
            task={task}
            columns={columns}
            canEdit={canEdit}
            includeCancelled={includeCancelled}
            onRequestChange={requestStatusOrColumnChange}
          />
        );
      case 'priority':
        return (
          <InlinePriorityEditor
            task={task}
            projectId={projectId}
            canEdit={canEdit}
            onPrioritySaved={onPrioritySaved}
          />
        );
      case 'issueType':
        return (
          <InlineSpreadsheetIssueTypeCell
            task={task}
            projectId={projectId}
            canEdit={canEdit}
            onIssueTypeSaved={onIssueTypeSaved}
          />
        );
      case 'assignee':
        return (
          <InlineAssigneeEditor
            task={task}
            projectId={projectId}
            seats={seats}
            canEdit={canEdit}
            variant="list"
            onAssigneeSaved={onAssigneeSaved}
          />
        );
      case 'due':
        return (
          <InlineDueDateEditor
            task={task}
            projectId={projectId}
            canEdit={canEdit}
            variant="list"
            onDueSaved={onDueSaved}
          />
        );
      case 'milestone':
        return (
          <InlineMilestoneEditor
            task={task}
            projectId={projectId}
            milestones={milestones}
            canEdit={canEdit}
            onMilestoneSaved={onMilestoneSaved}
          />
        );
      case 'cycle':
        return (
          <InlineSpreadsheetCycleCell
            task={task}
            cycles={cycles}
            cyclesEnabled={cyclesEnabled}
            canEdit={canEdit}
            onSetTaskCycle={onSetTaskCycle}
          />
        );
      case 'points':
        return (
          <InlineSpreadsheetPointsCell
            task={task}
            pointsEnabled={pointsEnabled}
            canEdit={canEdit}
            onSetTaskPoints={onSetTaskPoints}
          />
        );
      case 'labels':
        return (
          <InlineSpreadsheetLabelsCell
            slug={slug}
            projectId={projectId}
            task={task}
            labels={labels}
            canEdit={canEdit}
          />
        );
      default:
        return null;
    }
  };

  const renderTaskRow = (task: ProjectTaskCard, rowIndex: number) => {
    const selected = selectedSet.has(task.id);
    const kbdActive = activeTaskId === task.id;
    const pendingCreate = isOptimisticTaskPending(activeQueryClient, task.id);
    const titleLabel = taskTitleText(task);
    let colIdx = 0;

    return (
      <TableRow
        key={task.id}
        data-testid={`spreadsheet-row-${task.id}`}
        data-task-id={task.id}
        data-pending-create={pendingCreate ? 'true' : undefined}
        aria-busy={pendingCreate ? 'true' : undefined}
        data-task-status={task.status}
        data-state={selected ? 'selected' : undefined}
        data-kbd-active={kbdActive ? 'true' : undefined}
        className={cn(
          'border-b border-border transition-colors hover:bg-muted/40',
          pendingCreate && 'opacity-85',
          selected && 'bg-primary/5',
          kbdActive && 'ring-1 ring-inset ring-primary/50',
        )}
      >
        {showSelection && (
          <TableCell
            data-grid-row={rowIndex}
            data-grid-col={colIdx++}
            tabIndex={-1}
            className="w-11 px-1 py-1 align-middle text-xs focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none"
          >
            <button
              type="button"
              role="checkbox"
              disabled={pendingCreate}
              aria-checked={selected}
              aria-label={t('softwareMeta.bulk.selectTaskAria', { title: titleLabel })}
              data-testid="task-bulk-select"
              data-task-id={task.id}
              onClick={(e) => {
                e.stopPropagation();
                if (pendingCreate) return;
                onToggleTaskSelect(task.id, {
                  shiftKey: e.shiftKey,
                  orderedIds: selectableTaskIds,
                });
              }}
              className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-40 md:size-7"
            >
              <span
                aria-hidden="true"
                className={cn(
                  'grid size-4 place-items-center rounded border text-xs',
                  selected
                    ? 'border-primary bg-primary text-primary-foreground'
                    : 'border-border bg-card text-transparent',
                )}
              >
                ✓
              </span>
            </button>
          </TableCell>
        )}
        {visibleColumns.map((col) => {
          const isTitle = col.id === 'title';
          const currentColIdx = colIdx++;
          return (
            <TableCell
              key={col.id}
              data-grid-row={rowIndex}
              data-grid-col={currentColIdx}
              data-col-id={col.id}
              tabIndex={-1}
              className={cn(
                'px-2.5 py-1.5 align-middle text-xs whitespace-nowrap focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none',
                col.numeric && 'text-right tabular-nums',
                isTitle &&
                  cn(
                    'sticky left-0 z-[5] min-w-44 max-w-56 border-r border-border sm:min-w-56 sm:max-w-72',
                    selected ? 'bg-muted' : 'bg-card',
                  ),
              )}
            >
              {renderCell(col, task)}
            </TableCell>
          );
        })}
      </TableRow>
    );
  };

  let runningRowIndex = 0;

  return (
    <section
      className="w-full max-w-full min-w-0 space-y-2.5"
      data-testid="project-spreadsheet-view"
      aria-label={t('spreadsheet.regionLabel')}
    >
      {!hideTopBar && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="spreadsheet-row-count">
            {t('spreadsheet.rowCount', { count: String(visibleTasks.length) })}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            {sort && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="spreadsheet-clear-sort"
                onClick={() => setSort(null)}
                className="min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-7"
              >
                {t('spreadsheet.clearSort')}
              </Button>
            )}

            <Popover>
              <PopoverTrigger
                data-testid="spreadsheet-columns-picker-trigger"
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(
                      'min-h-11 gap-1.5 px-2.5 text-xs md:min-h-7',
                      hasCustomCols && 'border-primary/40 bg-primary/5 text-primary',
                    )}
                  />
                }
              >
                <ProjectIcon name="table" className="size-3.5 shrink-0" />
                <span>{t('spreadsheet.columnsPickerButton')}</span>
                <Badge variant="secondary" className="h-4.5 px-1.5 text-xs tabular-nums">
                  {String(visibleColumns.length)}
                </Badge>
              </PopoverTrigger>
              <PopoverContent
                align="end"
                data-testid="spreadsheet-columns-picker"
                className="max-h-80 w-64 max-w-[calc(100vw-2rem)] overflow-y-auto p-3"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
                  <PopoverTitle className="text-xs font-semibold">
                    {t('spreadsheet.columnsPickerTitle')}
                  </PopoverTitle>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={!hasCustomCols}
                    data-testid="spreadsheet-columns-reset"
                    onClick={() => colVisibilityActions.reset()}
                    className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
                  >
                    {t('spreadsheet.columnsReset')}
                  </Button>
                </div>
                <div className="mt-2 space-y-1">
                  {allColumns.map((col) => {
                    const visible = isSpreadsheetColumnVisible(col, colVisibility);
                    return (
                      <label
                        key={col.id}
                        className={cn(
                          'flex min-h-11 items-center justify-between gap-2 rounded-md px-1.5 text-xs md:min-h-7',
                          col.locked ? 'cursor-not-allowed opacity-70' : 'cursor-pointer hover:bg-muted/50',
                        )}
                      >
                        <span className="inline-flex min-w-0 items-center gap-2">
                          <Checkbox
                            checked={visible}
                            disabled={Boolean(col.locked)}
                            data-testid={`spreadsheet-col-toggle-${col.id}`}
                            onCheckedChange={(checked) => {
                              if (!col.locked) {
                                colVisibilityActions.setVisible(col.id, checked === true);
                              }
                            }}
                          />
                          <span className="truncate text-foreground">{columnLabel(col)}</span>
                        </span>
                        {col.kind === 'custom' && (
                          <Badge variant="outline" className="h-4.5 shrink-0 px-1 text-xs">
                            {t('spreadsheet.customColBadge')}
                          </Badge>
                        )}
                      </label>
                    );
                  })}
                </div>
              </PopoverContent>
            </Popover>
          </div>
        </div>
      )}

      {visibleTasks.length === 0 && !canEdit ? (
        <Empty title={t('detail.emptyBoard')} hint={t('detail.emptyBoardHint')} />
      ) : (
        <div className="w-full max-w-full min-w-0 overflow-hidden rounded-xl border border-border bg-card">
          <Table
            ref={tableRef}
            container={{
              className: 'w-full max-w-full min-w-0 overflow-x-auto',
              ...({ 'data-testid': 'spreadsheet-scroll-container' } as Record<string, string>),
            }}
            onKeyDown={handleTableKeyDown}
            aria-label={t('spreadsheet.tableLabel')}
            data-testid="project-spreadsheet-table"
            className="w-full border-collapse text-left text-xs"
          >
            <TableHeader className="border-b border-border bg-muted/80">
              <TableRow className="hover:bg-transparent">
                {showSelection && (
                  <TableHead scope="col" className="sticky top-0 z-10 h-auto w-11 bg-muted px-1 py-1 align-middle">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={allVisibleSelected ? true : someVisibleSelected ? 'mixed' : false}
                      disabled={selectableTaskIds.length === 0}
                      aria-label={t('spreadsheet.selectAllAria')}
                      data-testid="spreadsheet-select-all"
                      onClick={() => handleToggleSelectAll()}
                      className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:size-7"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          'grid size-4 place-items-center rounded border text-xs',
                          allVisibleSelected || someVisibleSelected
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'border-border bg-card text-transparent',
                        )}
                      >
                        {someVisibleSelected ? '-' : '✓'}
                      </span>
                    </button>
                  </TableHead>
                )}
                {visibleColumns.map((col) => {
                  const isTitle = col.id === 'title';
                  const isSorted = sort?.columnId === col.id;
                  const ariaSort: 'ascending' | 'descending' | 'none' = isSorted
                    ? sort.direction === 'asc'
                      ? 'ascending'
                      : 'descending'
                    : 'none';
                  return (
                    <TableHead
                      key={col.id}
                      scope="col"
                      aria-sort={ariaSort}
                      data-testid={`spreadsheet-th-${col.id}`}
                      className={cn(
                        'sticky top-0 z-10 h-auto bg-muted px-2.5 py-1 align-middle font-medium whitespace-nowrap text-muted-foreground',
                        col.numeric && 'text-right',
                        isTitle && 'left-0 z-20 min-w-44 max-w-56 border-r border-border sm:min-w-56 sm:max-w-72',
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => setSort((prev) => toggleSpreadsheetSort(prev, col.id))}
                        data-testid={`spreadsheet-sort-${col.id}`}
                        className={cn(
                          'inline-flex min-h-11 items-center gap-1 rounded px-1 text-xs font-medium text-foreground transition-colors hover:bg-background/70 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                          col.numeric && 'ml-auto flex-row-reverse',
                        )}
                      >
                        <span className="truncate">{columnLabel(col)}</span>
                        {isSorted && (
                          <ProjectIcon
                            name={sort.direction === 'asc' ? 'arrowUp' : 'arrowDown'}
                            className="size-3 shrink-0 text-primary"
                          />
                        )}
                      </button>
                    </TableHead>
                  );
                })}
              </TableRow>
            </TableHeader>

            <TableBody>
              {visibleTasks.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={totalColSpan} className="px-4 py-6 text-center text-xs text-muted-foreground">
                    {t('spreadsheet.emptyRowsHint')}
                  </TableCell>
                </TableRow>
              ) : !isGrouped ? (
                visibleTasks.map((task) => renderTaskRow(task, runningRowIndex++))
              ) : (
                groups.map((group) => {
                  const isCollapsed = collapsedGroupKeys.includes(group.key);
                  const isEditableGroup =
                    !group.readOnly && !(displayPrefs.groupBy === 'status' && group.key === 'cancelled');
                  const isQuickAddTarget = activeQuickAddGroup?.key === group.key;
                  return [
                    <TableRow
                      key={`group-${group.key}`}
                      data-testid={`spreadsheet-group-${group.key}`}
                      data-collapsed={isCollapsed ? 'true' : 'false'}
                      className="border-b border-border bg-muted/35 hover:bg-muted/35"
                    >
                      <TableCell colSpan={totalColSpan} className="px-2.5 py-1 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            aria-expanded={!isCollapsed}
                            data-testid={`spreadsheet-group-toggle-${group.key}`}
                            onClick={() => {
                              toggleGroupCollapsed(group.key);
                              if (isEditableGroup) setActiveGroupKey(group.key);
                            }}
                            className="inline-flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded px-1 text-left text-xs font-semibold text-foreground transition-colors hover:bg-background/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
                          >
                            <svg
                              viewBox="0 0 16 16"
                              className={cn(
                                'size-3.5 shrink-0 text-muted-foreground transition-transform',
                                !isCollapsed && 'rotate-90',
                              )}
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.75"
                              aria-hidden="true"
                            >
                              <path d="M6 3.5L10.5 8L6 12.5" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                            {group.dotClass && (
                              <span className={cn('size-2 shrink-0 rounded-full', group.dotClass)} aria-hidden="true" />
                            )}
                            <span className="truncate">{group.label}</span>
                            <Badge variant="outline" className="h-5 shrink-0 px-1.5 text-xs tabular-nums">
                              {String(group.tasks.length)}
                            </Badge>
                          </button>
                          {canEdit && isEditableGroup && (
                            <button
                              type="button"
                              onClick={() => setActiveGroupKey(group.key)}
                              aria-pressed={isQuickAddTarget}
                              data-testid={`spreadsheet-group-seed-${group.key}`}
                              className={cn(
                                'inline-flex min-h-11 shrink-0 items-center rounded px-2 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
                                isQuickAddTarget
                                  ? 'bg-primary/10 font-medium text-primary'
                                  : 'text-muted-foreground hover:bg-background/70 hover:text-foreground',
                              )}
                            >
                              {isQuickAddTarget ? t('spreadsheet.quickAddTargetActive') : t('spreadsheet.quickAddTargetPick')}
                            </button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>,
                    ...(!isCollapsed
                      ? group.tasks.map((task) => renderTaskRow(task, runningRowIndex++))
                      : []),
                  ];
                })
              )}

              {canEdit && (
                <TableRow
                  data-testid="spreadsheet-quick-add-row"
                  className="border-t border-border bg-muted/20 hover:bg-muted/20"
                >
                  <TableCell colSpan={totalColSpan} className="px-2.5 py-1.5 text-xs">
                    <form onSubmit={handleQuickAddSubmit} className="flex flex-wrap items-center gap-2">
                      <div className="flex min-w-44 flex-1 items-center gap-2">
                        <ProjectIcon name="plus" className="size-3.5 shrink-0 text-muted-foreground" />
                        <Input
                          type="text"
                          value={quickAddTitle}
                          disabled={creatingTask}
                          placeholder={t('spreadsheet.quickAddPlaceholder')}
                          aria-label={t('spreadsheet.quickAddAria')}
                          data-testid="spreadsheet-quick-add-input"
                          onChange={(e) => setQuickAddTitle(e.target.value)}
                          className="h-11 flex-1 border-transparent bg-transparent px-1.5 text-xs shadow-none focus-visible:border-border focus-visible:bg-background md:h-8"
                        />
                      </div>
                      {activeQuickAddGroup && (
                        <Badge
                          variant="outline"
                          className="h-5 shrink-0 gap-1 px-1.5 text-xs"
                          data-testid="spreadsheet-quick-add-seed-badge"
                        >
                          {activeQuickAddGroup.dotClass && (
                            <span
                              className={cn('size-1.5 rounded-full', activeQuickAddGroup.dotClass)}
                              aria-hidden="true"
                            />
                          )}
                          <span>{activeQuickAddGroup.label}</span>
                        </Badge>
                      )}
                      <Button
                        type="submit"
                        size="sm"
                        variant="outline"
                        loading={creatingTask}
                        disabled={!quickAddTitle.trim() || creatingTask}
                        data-testid="spreadsheet-quick-add-submit"
                        className="min-h-11 text-xs md:min-h-7"
                      >
                        {t('spreadsheet.quickAddSubmit')}
                      </Button>
                    </form>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>

            <TableFooter
              data-testid="spreadsheet-footer-summary"
              className="border-t border-border bg-muted/40 font-medium text-foreground"
            >
              <TableRow className="hover:bg-transparent">
                {showSelection && <TableCell className="px-2 py-2 text-xs" />}
                {visibleColumns.map((col) => {
                  const isTitle = col.id === 'title';
                  if (isTitle) {
                    return (
                      <TableCell
                        key={col.id}
                        data-testid="spreadsheet-footer-count"
                        className="sticky left-0 z-[5] border-r border-border bg-muted px-2.5 py-2 text-xs font-medium text-foreground tabular-nums"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span>{t('spreadsheet.footerCount', { count: String(rollups.taskCount) })}</span>
                          {hideTopBar && sort && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              data-testid="spreadsheet-clear-sort"
                              onClick={() => setSort(null)}
                              className="h-auto min-h-11 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-6"
                            >
                              {t('spreadsheet.clearSort')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    );
                  }
                  if (col.builtinId === 'points') {
                    return (
                      <TableCell
                        key={col.id}
                        data-testid="spreadsheet-footer-points"
                        className="px-2.5 py-2 text-right text-xs tabular-nums text-foreground"
                      >
                        {rollups.pointsTaskCount > 0
                          ? t('spreadsheet.footerPointsSum', { sum: String(rollups.totalPoints) })
                          : t('spreadsheet.emptyCell')}
                      </TableCell>
                    );
                  }
                  if (col.kind === 'custom' && col.customField) {
                    const rollup = rollups.customFields[col.customField.id];
                    if (!rollup) {
                      return <TableCell key={col.id} className="px-2.5 py-2 text-xs" />;
                    }
                    if (rollup.kind === 'number') {
                      return (
                        <TableCell
                          key={col.id}
                          data-testid={`spreadsheet-footer-cf-${col.customField.id}`}
                          className="px-2.5 py-2 text-right text-xs tabular-nums"
                        >
                          <div>
                            <span className="text-muted-foreground">{t('customFields.rollupSum')} </span>
                            <span className="font-semibold text-foreground">
                              {formatCustomFieldMoneyDisplay(rollup.sum, null)}
                            </span>
                          </div>
                          <div className="text-muted-foreground">
                            {t('customFields.rollupAvg')} {formatCustomFieldMoneyDisplay(rollup.avg, null)}
                          </div>
                        </TableCell>
                      );
                    }
                    return (
                      <TableCell
                        key={col.id}
                        data-testid={`spreadsheet-footer-cf-${col.customField.id}`}
                        className="px-2.5 py-2 text-right text-xs tabular-nums"
                      >
                        <div className="space-y-0.5">
                          {rollup.byCurrency.map((item) => (
                            <div key={item.currencyCode}>
                              <span className="text-muted-foreground">{t('customFields.rollupSum')} </span>
                              <span className="font-semibold text-foreground">
                                {formatCustomFieldMoneyDisplay(item.sum, item.currencyCode)}
                              </span>
                              <span className="text-muted-foreground">
                                {' · '}
                                {t('customFields.rollupAvg')}{' '}
                                {formatCustomFieldMoneyDisplay(item.avg, item.currencyCode)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </TableCell>
                    );
                  }
                  return <TableCell key={col.id} className="px-2.5 py-2 text-xs" />;
                })}
              </TableRow>
            </TableFooter>
          </Table>
        </div>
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
              onMoveColumn(pendingBlockedMove.task.id, pendingBlockedMove.column);
            } else {
              onMoveStatus(pendingBlockedMove.task.id, pendingBlockedMove.nextStatus);
            }
            setPendingBlockedMove(null);
          }}
        />
      )}
    </section>
  );
}
