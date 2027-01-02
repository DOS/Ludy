// Team tasks (ADR-0029, issue #258): work given to positions of the chart, held by members or AI agents. Every member
// reads them; owners, admins and members give work, comment and change status. A task made from untrusted content
// (an email, a run that read one) is marked, so nobody acts on it unchecked.
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_TASK_MAP_LIMIT,
  type FilterAst,
  type ProjectBoard,
  type ProjectTaskPriority,
  type ProjectTaskRef,
  type SavedViewSort,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { CalendarIcon } from '@ludy/ui/components/calendar-icon';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { TaskChecklistBadge, isTaskStaleRevision, taskRevisionPrecondition } from '../components/task-checklist.tsx';
import { EditTaskPanel, NewTaskPanel } from '../components/task-panel.tsx';
import { TaskFilterBar } from '../components/task-filter-bar.tsx';
import { DirectMeetingLink, TaskDetailWorkspace } from '../components/tasks/task-detail-workspace.tsx';
import { DataTable, Empty, ErrorText, ListSkeleton, LoadError, PageHeader, PageSkeleton } from '../components/ui.tsx';
import { ViewTabs, type ViewState } from '../components/view-tabs.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  OPEN_TASK_STATUSES,
  TASK_LIST_LIMIT,
  TASK_STATUSES,
  agentPermissions,
  taskDueDay,
  taskDueFromDay,
  type TaskFilter,
  type TaskStatus,
  type TasksSearch,
} from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import { formatDateValue } from '../lib/date-input.ts';
import { isModuleOff } from '../lib/errors.ts';
import { browserTimeZone, myWorkShortcut, stepSelection } from '../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../lib/project-optimistic.ts';
import {
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_TASK_PRIORITIES,
  filterTasksByProject,
  isTaskOverdue,
  projectsInstalled,
  taskProjectMap,
  taskProjectOptions,
  taskStatusVariant,
} from '../lib/projects.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { withSearch } from '../lib/search.ts';
import { EMPTY_TASK_FILTER, astToTaskFilter, taskFilterToAst, type TaskFilterState } from '../lib/task-filter.ts';
import { taskTitleText } from '../lib/task-title.ts';
import {
  createHoverPrefetchScheduler,
  defaultTaskGetInput,
  normalizeTaskId,
  prefetchTask,
  scheduleIdleTaskWarm,
  selectIdleWarmTaskIds,
  type HoverPrefetchScheduler,
} from '../lib/tasks-prefetch.ts';
import { toast } from '../lib/toast.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';

type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;
type TaskRow = Awaited<ReturnType<typeof orpc.tasks.list.call>>[number];

export { DirectMeetingLink };

/** Caps parallel project board reads for priority metadata on the global /tasks list. */
export const TASK_MAX_PRIORITY_BOARDS = 8;

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  todo: 'bg-muted-foreground/50',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/30',
};

export interface InlineTaskMutationGuard {
  originOrg: string | null;
  originEpoch: number;
}

export function captureInlineTaskGuard(client: QueryClient): InlineTaskMutationGuard {
  return {
    originOrg: captureCurrentOrg(),
    originEpoch: getCacheEpoch(client),
  };
}

export function isInlineTaskGuardCurrent(
  client: QueryClient,
  guard: InlineTaskMutationGuard,
): boolean {
  return isSameOrgContext(guard.originOrg) && getCacheEpoch(client) === guard.originEpoch;
}

export interface TaskPriorityMeta {
  priority: ProjectTaskPriority;
  projectId: string;
  archived: boolean;
}

export function collectPriorityBoardIds(
  tasks: readonly Pick<TaskRow, 'id'>[],
  projectByTask: ReadonlyMap<string, ProjectTaskRef>,
  maxBoards = TASK_MAX_PRIORITY_BOARDS,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    const project = projectByTask.get(task.id);
    if (!project || seen.has(project.id)) continue;
    seen.add(project.id);
    ids.push(project.id);
    if (ids.length >= maxBoards) break;
  }
  return ids;
}

export function priorityByTaskFromBoards(
  boards: readonly (Pick<ProjectBoard, 'project' | 'tasks'> | undefined)[],
): Map<string, TaskPriorityMeta> {
  const map = new Map<string, TaskPriorityMeta>();
  for (const board of boards) {
    if (!board) continue;
    const archived = board.project.status === 'archived';
    for (const task of board.tasks) {
      map.set(task.id, {
        priority: task.priority ?? 'none',
        projectId: board.project.id,
        archived,
      });
    }
  }
  return map;
}

export function formatTaskDueLabel(due: string | null | undefined, timeZone: string): string {
  const day = taskDueDay(due, timeZone);
  return day ? formatDateValue(day, 'day') : '';
}

function positionTitle(chart: Chart | undefined, id: string | null, root: string, unknown: string): string {
  if (id === null) return root;
  return chart?.positions.find((p) => p.id === id)?.title ?? unknown;
}

export interface TaskStatusSnapshot {
  entries: Array<[QueryKey, TaskStatus]>;
  token: number;
  guard: InlineTaskMutationGuard;
}

export interface TaskDueSnapshot {
  entries: Array<[QueryKey, string | null]>;
  token: number;
  guard: InlineTaskMutationGuard;
}

interface PriorityBoardSnapshot {
  queryKey: QueryKey;
  previousPriority: ProjectTaskPriority | undefined;
  token: number;
  guard: InlineTaskMutationGuard;
}

export function patchTaskInList<T extends { id: string }>(
  rows: readonly T[],
  taskId: string,
  patch: Partial<T>,
): T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (row.id !== taskId) return row;
    changed = true;
    return { ...row, ...patch };
  });
  return changed ? next : [...rows];
}

export function patchPriorityInBoard<T extends Pick<ProjectBoard, 'tasks'>>(
  board: T,
  taskId: string,
  priority: ProjectTaskPriority,
): T {
  let changed = false;
  const nextTasks = board.tasks.map((card) => {
    if (card.id !== taskId) return card;
    changed = true;
    return { ...card, priority };
  });
  return changed ? { ...board, tasks: nextTasks } : board;
}

interface InlineDuePopoverProps {
  task: TaskRow;
  timeZone: string;
  dueLabel: string;
  overdue: boolean;
  pending: boolean;
  onSave: (nextDay: string) => void;
}

function InlineDuePopover({ task, timeZone, dueLabel, overdue, pending, onSave }: InlineDuePopoverProps) {
  const t = useTranslations('tasks');
  const [open, setOpen] = useState(false);
  const currentDay = taskDueDay(task.due, timeZone);
  const [draftDay, setDraftDay] = useState(currentDay);
  const [draftInvalid, setDraftInvalid] = useState(false);
  const title = taskTitleText(task);
  const errorId = `task-due-error-${task.id}`;

  const handleOpenChange = (next: boolean) => {
    if (next) {
      setDraftDay(taskDueDay(task.due, timeZone));
      setDraftInvalid(false);
    }
    setOpen(next);
  };

  const commit = (nextDay: string) => {
    setOpen(false);
    if (nextDay !== currentDay) {
      onSave(nextDay);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        type="button"
        disabled={pending}
        aria-busy={pending || undefined}
        aria-label={t('dueEditAria', { title, value: dueLabel || t('noDueDate') })}
        data-testid="task-inline-due-trigger"
        className={cn(
          'inline-flex max-w-full min-w-0 flex-wrap items-center gap-1.5 rounded-md px-2 py-1 text-left text-xs tabular-nums transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-60 max-sm:min-h-11',
          overdue ? 'font-medium text-destructive' : dueLabel ? 'text-foreground' : 'text-subtle-foreground',
        )}
      >
        <CalendarIcon className="size-3.5 shrink-0" />
        <span className="truncate">{dueLabel || t('noDueDate')}</span>
        {overdue && (
          <Badge variant="destructive" className="px-1.5 py-0 text-xs" data-testid="task-overdue-badge">
            {t('overdue')}
          </Badge>
        )}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 max-w-[calc(100vw-2rem)] space-y-3 p-3" data-testid="task-inline-due-popover">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-foreground">{t('duePopoverTitle')}</p>
          <DateInput
            value={draftDay}
            onChange={setDraftDay}
            keepInvalidOnBlur
            onInvalidChange={setDraftInvalid}
            aria-label={t('dueAria', { title })}
            aria-describedby={draftInvalid ? errorId : undefined}
            inputClassName="min-h-11 sm:min-h-9"
            data-testid="task-inline-due-input"
          />
          {draftInvalid && (
            <p id={errorId} role="alert" className="text-xs text-destructive">
              {t('dueInvalid')}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {task.due !== null && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mr-auto min-h-11 text-xs sm:min-h-8"
              data-testid="task-inline-due-clear"
              onClick={() => commit('')}
            >
              {t('clearDue')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 text-xs sm:min-h-8"
            onClick={() => handleOpenChange(false)}
          >
            {t('cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={draftInvalid}
            className="min-h-11 text-xs sm:min-h-8"
            data-testid="task-inline-due-save"
            onClick={() => commit(draftDay)}
          >
            {t('save')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function TasksPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  const activeQueryClient = useQueryClient();
  const viewerTz = browserTimeZone();
  // The tab and project filter live in the address (#1513, #2593), left out for the defaults.
  const search: TasksSearch = useSearch({ strict: false });
  const navigate = useNavigate();
  const filter: TaskFilter = search.filter ?? 'open';
  const setFilter = (next: TaskFilter) =>
    void navigate({
      to: '/$slug/tasks',
      params: { slug },
      search: withSearch(search, { filter: next === 'open' ? undefined : next }),
    });
  const [bar, setBar] = useState<TaskFilterState>(EMPTY_TASK_FILTER);
  const [sort, setSort] = useState<SavedViewSort | null>(null);
  const filters: FilterAst = taskFilterToAst(bar);
  const searchTerm = useDebounced(bar.search.trim(), 300);
  const applied: FilterAst = taskFilterToAst({ ...bar, search: searchTerm });
  const viewed = applied.all.length > 0 || sort !== null;
  const applyView = ({ filters: next, sort: nextSort }: ViewState) => {
    setBar(astToTaskFilter(next));
    setSort(nextSort);
  };
  const org = useQuery(orpc.org.get.queryOptions());
  const chart = useQuery(orpc.chart.get.queryOptions());
  const baseInput = filter === 'mine' ? { mine: true } : filter === 'open' ? { status: [...OPEN_TASK_STATUSES] } : {};
  const baseWithoutStatusOverride = filter === 'open' && applied.all.some((c) => c.field === 'status') ? {} : baseInput;
  const input = viewed ? { ...baseWithoutStatusOverride, filters: applied, ...(sort ? { sort } : {}) } : baseInput;
  const tasks = useQuery({
    ...orpc.tasks.list.queryOptions({ input }),
    placeholderData: keepPreviousData,
  });
  const perms = agentPermissions(org.data?.role);
  // The panel over the list: a new task, or one task opened from its row.
  const [panel, setPanel] = useState<{ kind: 'new' } | { kind: 'edit'; id: string } | null>(null);
  useEffect(() => {
    if (search.new !== '1' || !perms.tasks) return;
    setPanel({ kind: 'new' });
    void navigate({
      to: '/$slug/tasks',
      params: { slug },
      search: withSearch(search, { new: undefined }),
      replace: true,
    });
  }, [search, perms.tasks, slug, navigate]);

  const hasProjectsModule = projectsInstalled();
  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: {} }),
    enabled: hasProjectsModule,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });
  const taskIds = useMemo(() => (tasks.data ?? []).slice(0, PROJECT_TASK_MAP_LIMIT).map((task) => task.id), [tasks.data]);
  const taskProjectsPlaceholder = useMemo(
    () => createOrgScopedKeepPreviousData(activeQueryClient, slug, captureCurrentOrg),
    [activeQueryClient, slug],
  );
  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds } }),
    enabled: hasProjectsModule && !isModuleOff(projectsQuery.error) && taskIds.length > 0,
    placeholderData: taskProjectsPlaceholder,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });
  const projectsActive = hasProjectsModule && !isModuleOff(projectsQuery.error) && !isModuleOff(taskProjectsQuery.error);
  const projectsListError = projectsActive ? projectsQuery.error : null;
  const taskProjectsError = projectsActive && taskIds.length > 0 ? taskProjectsQuery.error : null;
  const taskProjectsPending = projectsActive && taskIds.length > 0 && taskProjectsQuery.isPending;
  const projectByTask = useMemo(() => taskProjectMap(taskProjectsQuery.data ?? []), [taskProjectsQuery.data]);
  const projectOptions = useMemo(
    () => (projectsActive ? taskProjectOptions(projectsQuery.data?.projects ?? [], taskProjectsQuery.data ?? []) : []),
    [projectsActive, projectsQuery.data?.projects, taskProjectsQuery.data],
  );
  const projectFilter = projectsActive ? (search.project ?? '') : '';
  const projectFilterUnlisted = projectFilter !== '' && projectFilter !== 'none' && !projectOptions.some((p) => p.id === projectFilter);
  const setProjectFilter = (next: string) =>
    void navigate({
      to: '/$slug/tasks',
      params: { slug },
      search: withSearch(search, { project: next === '' ? undefined : (next as TasksSearch['project']) }),
    });
  const waitingProjectFilter = projectFilter !== '' && (taskProjectsPending || taskProjectsQuery.isPlaceholderData);
  const projectFilterError = projectFilter !== '' ? taskProjectsError : null;
  const visibleTasks = useMemo(
    () => (projectsActive ? filterTasksByProject(tasks.data ?? [], projectByTask, projectFilter) : (tasks.data ?? [])),
    [projectsActive, tasks.data, projectByTask, projectFilter],
  );
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;
  const visibleTaskIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of visibleTasks) {
      const normalized = normalizeTaskId(item.id);
      if (normalized) ids.add(normalized);
    }
    return ids;
  }, [visibleTasks]);
  const visibleTaskIdsRef = useRef<ReadonlySet<string>>(visibleTaskIds);
  visibleTaskIdsRef.current = visibleTaskIds;
  const pendingPrefetchRef = useRef<{ id: string; org: string; epoch: number } | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const triggerTaskPrefetch = useCallback(
    (
      taskId: string,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      const normalizedId = normalizeTaskId(taskId);
      if (!normalizedId) return Promise.resolve();
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      return prefetchTask(
        {
          queryClient: activeQueryClient,
          orgSlug: expectedOrg,
          getCurrentOrg: () => {
            if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return null;
            return captureCurrentOrg();
          },
          getQueryOptions: (id) =>
            orpc.tasks.get.queryOptions({ input: defaultTaskGetInput(id) }),
          getEpoch: () => getCacheEpoch(activeQueryClient),
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        normalizedId,
      );
    },
    [activeQueryClient],
  );

  const warmFilterKey = JSON.stringify({
    slug,
    filter,
    projectFilter,
    applied,
    sort,
  });

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((taskId) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.id !== taskId) return;
      if (!visibleTaskIdsRef.current.has(taskId)) return;
      void triggerTaskPrefetch(taskId, pending.org, pending.epoch);
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerTaskPrefetch]);

  useEffect(() => {
    return () => {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    };
  }, [slug, cacheEpoch, warmFilterKey]);

  const scheduleTaskPrefetch = useCallback(
    (taskId: string) => {
      if (!orgMatchesSlugRef.current) return;
      const normalizedId = normalizeTaskId(taskId);
      if (!normalizedId || !visibleTaskIdsRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(normalizedId);
    },
    [activeQueryClient],
  );

  const cancelTaskPrefetch = useCallback((taskId?: string) => {
    const normalizedId = taskId !== undefined ? normalizeTaskId(taskId) : undefined;
    if (taskId !== undefined && !normalizedId) return;
    if (normalizedId === undefined || pendingPrefetchRef.current?.id === normalizedId) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(normalizedId ?? undefined);
  }, []);

  const listReadyForWarm =
    orgMatchesSlug &&
    !waitingProjectFilter &&
    !projectFilterError &&
    !tasks.isPending &&
    !tasks.isFetching &&
    !tasks.isPlaceholderData &&
    !tasks.error &&
    Array.isArray(tasks.data);
  const idleWarmIds = useMemo(
    () => selectIdleWarmTaskIds(visibleTasks),
    [visibleTasks],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;

  // Idle-warm `tasks.get` for up to 2 visible tasks using the exact query options
  // read by `TaskDetailPage` / `TaskDetailWorkspace`, skipping hidden tabs, Save-Data, and empty lists.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleTaskWarm({
      ids: targets,
      isCancelled: () => {
        if (activeSlugRef.current !== originSlug) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) =>
        triggerTaskPrefetch(targetId, originSlug, originEpoch, {
          ignoreInvalidatedWithinStaleTime: true,
        }),
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    warmFilterKey,
    idleWarmKey,
    triggerTaskPrefetch,
  ]);

  // Load bounded project board metadata only when Projects is active so we can show and inline-edit real task priority.
  const priorityBoardIds = useMemo(
    () => (projectsActive ? collectPriorityBoardIds(visibleTasks, projectByTask) : []),
    [projectsActive, visibleTasks, projectByTask],
  );
  const priorityBoardQueries = useQueries({
    queries: priorityBoardIds.map((projectId) => ({
      ...orpc.projects.board.queryOptions({ input: { projectId, includeCancelled: true } }),
      staleTime: 60_000,
      retry: (count: number, error: unknown) => !isModuleOff(error) && count < 1,
    })),
  });
  const priorityBoardSet = useMemo(() => new Set(priorityBoardIds), [priorityBoardIds]);
  const boardStatusByProject = useMemo(() => {
    const map = new Map<string, 'pending' | 'error' | 'ready' | 'module_off'>();
    priorityBoardIds.forEach((projectId, idx) => {
      const q = priorityBoardQueries[idx];
      if (!q || q.isPending) map.set(projectId, 'pending');
      else if (q.error) map.set(projectId, isModuleOff(q.error) ? 'module_off' : 'error');
      else map.set(projectId, 'ready');
    });
    return map;
  }, [priorityBoardIds, priorityBoardQueries]);
  const priorityBoardError = useMemo(() => {
    for (const q of priorityBoardQueries) {
      if (q.error && !isModuleOff(q.error)) return q.error;
    }
    return null;
  }, [priorityBoardQueries]);
  const priorityByTask = useMemo(
    () => priorityByTaskFromBoards(priorityBoardQueries.map((q) => q.data)),
    [priorityBoardQueries],
  );

  // Per-field concurrency tokens and pending trackers prevent stale rollbacks and double submits.
  const tokenSeqRef = useRef(0);
  const latestTokenRef = useRef(new Map<string, number>());
  const [pendingStatusIds, setPendingStatusIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDueIds, setPendingDueIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingPriorityIds, setPendingPriorityIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inlineError, setInlineError] = useState<{ message: string; guard: InlineTaskMutationGuard } | null>(null);
  const visibleInlineError =
    inlineError && isInlineTaskGuardCurrent(activeQueryClient, inlineError.guard) ? inlineError.message : null;

  const setPendingFlag = (
    setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
    taskId: string,
    active: boolean,
  ) => {
    setter((prev) => {
      const has = prev.has(taskId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  };

  const nextFieldToken = (field: 'status' | 'due' | 'priority', taskId: string): number => {
    const token = ++tokenSeqRef.current;
    latestTokenRef.current.set(`${field}:${taskId}`, token);
    return token;
  };

  const isLatestFieldToken = (field: 'status' | 'due' | 'priority', taskId: string, token: number): boolean =>
    latestTokenRef.current.get(`${field}:${taskId}`) === token;

  const tasksListRootKey = orpc.tasks.list.key();
  const projectsBoardRootKey = orpc.projects.board.key();
  const myWorkRootKey = orpc.notes.todos.myWork.key();
  const baseSetStatus = orpc.tasks.setStatus.mutationOptions();
  const inlineStatusMutation = useMutation<
    unknown,
    unknown,
    { payload: { id: string; status: TaskStatus; idempotencyKey: string }; guard: InlineTaskMutationGuard },
    TaskStatusSnapshot
  >({
    ...(baseSetStatus.mutationKey ? { mutationKey: baseSetStatus.mutationKey } : {}),
    mutationFn: async (vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return undefined;
      if (typeof baseSetStatus.mutationFn === 'function') {
        return (baseSetStatus.mutationFn as (v: typeof vars.payload) => Promise<unknown>)(vars.payload);
      }
      return orpc.tasks.setStatus.call(vars.payload);
    },
    onMutate: async (vars) => {
      const token = nextFieldToken('status', vars.payload.id);
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) {
        return { entries: [], token, guard: vars.guard };
      }
      setInlineError(null);
      setPendingFlag(setPendingStatusIds, vars.payload.id, true);
      await activeQueryClient.cancelQueries({ queryKey: tasksListRootKey });
      const entries: Array<[QueryKey, TaskStatus]> = [];
      for (const [queryKey, data] of activeQueryClient.getQueriesData<TaskRow[]>({ queryKey: tasksListRootKey })) {
        if (!Array.isArray(data)) continue;
        if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) break;
        const match = data.find((row) => row.id === vars.payload.id);
        if (!match) continue;
        entries.push([queryKey, match.status as TaskStatus]);
        activeQueryClient.setQueryData<TaskRow[]>(
          queryKey,
          patchTaskInList(data, vars.payload.id, { status: vars.payload.status }),
        );
      }
      return { entries, token, guard: vars.guard };
    },
    onSuccess: (_data, vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      toast(t('inlineUpdated'), 'success');
    },
    onError: (err, vars, ctx) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      if (ctx && isLatestFieldToken('status', vars.payload.id, ctx.token)) {
        for (const [queryKey, previousStatus] of ctx.entries) {
          const current = activeQueryClient.getQueryData<TaskRow[]>(queryKey);
          if (!Array.isArray(current)) continue;
          activeQueryClient.setQueryData<TaskRow[]>(
            queryKey,
            patchTaskInList(current, vars.payload.id, { status: previousStatus }),
          );
        }
      }
      const message = errorMessage(err);
      setInlineError({ message, guard: vars.guard });
      toast(message, 'error');
    },
    onSettled: async (_data, _err, vars, ctx) => {
      try {
        if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
        void activeQueryClient.invalidateQueries({ queryKey: orpc.tasks.get.key() });
        void activeQueryClient.invalidateQueries({ queryKey: projectsBoardRootKey });
        void activeQueryClient.invalidateQueries({ queryKey: myWorkRootKey });
        await activeQueryClient.invalidateQueries({ queryKey: tasksListRootKey });
      } finally {
        if (!ctx || !isInlineTaskGuardCurrent(activeQueryClient, vars.guard) || isLatestFieldToken('status', vars.payload.id, ctx.token)) {
          setPendingFlag(setPendingStatusIds, vars.payload.id, false);
        }
      }
    },
  });

  const baseUpdateTask = orpc.tasks.update.mutationOptions();
  type InlineDueResult = { taskId?: string; revision?: number | undefined } | undefined;
  const inlineDueMutation = useMutation<
    InlineDueResult,
    unknown,
    { payload: { id: string; due: string | null; expectedRevision?: number; idempotencyKey: string }; guard: InlineTaskMutationGuard },
    TaskDueSnapshot
  >({
    ...(baseUpdateTask.mutationKey ? { mutationKey: baseUpdateTask.mutationKey } : {}),
    mutationFn: async (vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return undefined;
      if (typeof baseUpdateTask.mutationFn === 'function') {
        return (baseUpdateTask.mutationFn as (v: typeof vars.payload) => Promise<InlineDueResult>)(vars.payload);
      }
      return orpc.tasks.update.call(vars.payload);
    },
    onMutate: async (vars) => {
      const token = nextFieldToken('due', vars.payload.id);
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) {
        return { entries: [], token, guard: vars.guard };
      }
      setInlineError(null);
      setPendingFlag(setPendingDueIds, vars.payload.id, true);
      await activeQueryClient.cancelQueries({ queryKey: tasksListRootKey });
      const entries: Array<[QueryKey, string | null]> = [];
      for (const [queryKey, data] of activeQueryClient.getQueriesData<TaskRow[]>({ queryKey: tasksListRootKey })) {
        if (!Array.isArray(data)) continue;
        if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) break;
        const match = data.find((row) => row.id === vars.payload.id);
        if (!match) continue;
        entries.push([queryKey, match.due]);
        activeQueryClient.setQueryData<TaskRow[]>(
          queryKey,
          patchTaskInList(data, vars.payload.id, { due: vars.payload.due }),
        );
      }
      return { entries, token, guard: vars.guard };
    },
    onSuccess: (data, vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      if (data && typeof data.revision === 'number') {
        for (const [queryKey, rows] of activeQueryClient.getQueriesData<TaskRow[]>({ queryKey: tasksListRootKey })) {
          if (!Array.isArray(rows)) continue;
          activeQueryClient.setQueryData<TaskRow[]>(
            queryKey,
            patchTaskInList(rows, vars.payload.id, { revision: data.revision }),
          );
        }
      }
      toast(t('inlineUpdated'), 'success');
    },
    onError: (err, vars, ctx) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      if (ctx && isLatestFieldToken('due', vars.payload.id, ctx.token)) {
        for (const [queryKey, previousDue] of ctx.entries) {
          const current = activeQueryClient.getQueryData<TaskRow[]>(queryKey);
          if (!Array.isArray(current)) continue;
          activeQueryClient.setQueryData<TaskRow[]>(
            queryKey,
            patchTaskInList(current, vars.payload.id, { due: previousDue }),
          );
        }
      }
      const message = errorMessage(err);
      setInlineError({ message, guard: vars.guard });
      toast(message, 'error');
      if (isTaskStaleRevision(err)) {
        void activeQueryClient.invalidateQueries({ queryKey: tasksListRootKey });
      }
    },
    onSettled: async (_data, _err, vars, ctx) => {
      try {
        if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
        void activeQueryClient.invalidateQueries({ queryKey: orpc.tasks.get.key() });
        void activeQueryClient.invalidateQueries({ queryKey: projectsBoardRootKey });
        void activeQueryClient.invalidateQueries({ queryKey: myWorkRootKey });
        await activeQueryClient.invalidateQueries({ queryKey: tasksListRootKey });
      } finally {
        if (!ctx || !isInlineTaskGuardCurrent(activeQueryClient, vars.guard) || isLatestFieldToken('due', vars.payload.id, ctx.token)) {
          setPendingFlag(setPendingDueIds, vars.payload.id, false);
        }
      }
    },
  });

  const baseSetMetadata = orpc.projects.task.setMetadata.mutationOptions();
  const inlinePriorityMutation = useMutation<
    unknown,
    unknown,
    { payload: { projectId: string; taskId: string; priority: ProjectTaskPriority; idempotencyKey: string }; guard: InlineTaskMutationGuard },
    PriorityBoardSnapshot
  >({
    ...(baseSetMetadata.mutationKey ? { mutationKey: baseSetMetadata.mutationKey } : {}),
    mutationFn: async (vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return undefined;
      if (typeof baseSetMetadata.mutationFn === 'function') {
        return (baseSetMetadata.mutationFn as (v: typeof vars.payload) => Promise<unknown>)(vars.payload);
      }
      return orpc.projects.task.setMetadata.call(vars.payload);
    },
    onMutate: async (vars) => {
      const token = nextFieldToken('priority', vars.payload.taskId);
      const queryKey = orpc.projects.board.queryOptions({ input: { projectId: vars.payload.projectId, includeCancelled: true } }).queryKey;
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) {
        return { queryKey, previousPriority: undefined, token, guard: vars.guard };
      }
      setInlineError(null);
      setPendingFlag(setPendingPriorityIds, vars.payload.taskId, true);
      await activeQueryClient.cancelQueries({ queryKey });
      const previous = activeQueryClient.getQueryData<ProjectBoard>(queryKey);
      const previousPriority = previous?.tasks.find((card) => card.id === vars.payload.taskId)?.priority;
      if (previous && previousPriority !== undefined && isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) {
        activeQueryClient.setQueryData<ProjectBoard>(
          queryKey,
          patchPriorityInBoard(previous, vars.payload.taskId, vars.payload.priority),
        );
      }
      return { queryKey, previousPriority, token, guard: vars.guard };
    },
    onSuccess: (_data, vars) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      toast(t('inlineUpdated'), 'success');
    },
    onError: (err, vars, ctx) => {
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      if (ctx && ctx.previousPriority !== undefined && isLatestFieldToken('priority', vars.payload.taskId, ctx.token)) {
        const current = activeQueryClient.getQueryData<ProjectBoard>(ctx.queryKey);
        if (current) {
          activeQueryClient.setQueryData<ProjectBoard>(
            ctx.queryKey,
            patchPriorityInBoard(current, vars.payload.taskId, ctx.previousPriority),
          );
        }
      }
      const message = errorMessage(err);
      setInlineError({ message, guard: vars.guard });
      toast(message, 'error');
    },
    onSettled: (_data, _err, vars, ctx) => {
      if (!ctx || !isInlineTaskGuardCurrent(activeQueryClient, vars.guard) || isLatestFieldToken('priority', vars.payload.taskId, ctx.token)) {
        setPendingFlag(setPendingPriorityIds, vars.payload.taskId, false);
      }
      if (!isInlineTaskGuardCurrent(activeQueryClient, vars.guard)) return;
      void activeQueryClient.invalidateQueries({ queryKey: projectsBoardRootKey });
    },
  });

  // The keys of My work work here too (DESIGN.md 5.2): N a new task, J and K the next and previous row, E edit the selected one. They do nothing
  // while a field, the filter popover or the panel has the keyboard, and the hint at the foot of the list says so.
  const [selected, setSelected] = useState<string | null>(null);
  const order = useMemo(() => visibleTasks.map((task) => task.id), [visibleTasks]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const action = panel === null ? myWorkShortcut(event) : null;
      if (!action) return;
      if (action === 'new' && perms.tasks) {
        event.preventDefault();
        setPanel({ kind: 'new' });
      } else if (action === 'next' || action === 'previous') {
        event.preventDefault();
        const id = stepSelection(order, selected, action === 'next' ? 1 : -1);
        setSelected(id);
        if (id) document.querySelector(`[data-task-id="${id}"]`)?.scrollIntoView({ block: 'nearest' });
      } else if (action === 'edit' && perms.tasks && selected && order.includes(selected)) {
        event.preventDefault();
        setPanel({ kind: 'edit', id: selected });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel, perms.tasks, order, selected]);

  const nowMs = Date.now();

  return (
    <div className="px-4 pt-4 pb-6 md:px-6 md:pt-5" data-testid="tasks-workspace">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          perms.tasks ? (
            <Button type="button" data-testid="task-add" onClick={() => setPanel({ kind: 'new' })}>
              {t('addTask')}
            </Button>
          ) : undefined
        }
      />
      {panel?.kind === 'new' && perms.tasks && <NewTaskPanel chart={chart.data} onClose={() => setPanel(null)} />}
      {panel?.kind === 'edit' && perms.tasks && <EditTaskPanel taskId={panel.id} chart={chart.data} onClose={() => setPanel(null)} />}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <Tabs value={filter} onValueChange={(value) => setFilter(value as TaskFilter)}>
          <TabsList>
            <TabsTrigger value="open">{t('filterOpen')}</TabsTrigger>
            <TabsTrigger value="mine">{t('filterMine')}</TabsTrigger>
            <TabsTrigger value="all">{t('filterAll')}</TabsTrigger>
          </TabsList>
        </Tabs>
        {projectsActive && (
          <div className="flex min-w-44 items-center gap-2">
            <Label htmlFor="tasks-project-filter" className="sr-only">
              {t('projectFilter')}
            </Label>
            <NativeSelect
              id="tasks-project-filter"
              aria-label={t('projectFilter')}
              data-testid="tasks-project-filter"
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="h-9 w-full text-xs sm:h-8"
            >
              <NativeSelectOption value="">{t('allProjects')}</NativeSelectOption>
              {projectFilterUnlisted && <NativeSelectOption value={projectFilter}>{t('selectedProject')}</NativeSelectOption>}
              {projectOptions.map((project) => (
                <NativeSelectOption key={project.id} value={project.id}>
                  {project.name}
                </NativeSelectOption>
              ))}
              <NativeSelectOption value="none">{t('noProject')}</NativeSelectOption>
            </NativeSelect>
          </div>
        )}
      </div>
      <div className="mb-3 space-y-2">
        <ViewTabs scope="kernel.task" filters={filters} sort={sort} onApply={applyView} />
        <TaskFilterBar
          popover
          variant="embedded"
          className="rounded-lg border border-border"
          idPrefix="tasks-filter"
          bar={bar}
          setBar={setBar}
          sort={sort}
          setSort={setSort}
          positions={(chart.data?.positions ?? []).map((p) => ({ id: p.id, label: p.title }))}
        />
      </div>
      {visibleInlineError && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2" data-testid="tasks-inline-error">
          <ErrorText>{visibleInlineError}</ErrorText>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 text-xs sm:min-h-8"
            onClick={() => setInlineError(null)}
          >
            {t('dismissError')}
          </Button>
        </div>
      )}
      {tasks.isPending || waitingProjectFilter ? (
        <ListSkeleton />
      ) : tasks.error ? (
        <LoadError error={tasks.error} refetch={tasks.refetch} isFetching={tasks.isFetching} />
      ) : projectFilterError ? (
        <ErrorText>{errorMessage(projectFilterError)}</ErrorText>
      ) : tasks.data.length === 0 ? (
        <>
          {projectsListError && (
            <div className="mb-2">
              <ErrorText>{errorMessage(projectsListError)}</ErrorText>
            </div>
          )}
          <Empty title={t('empty')} hint={t(filter === 'mine' ? 'emptyMineHint' : perms.tasks ? 'emptyHint' : 'emptyHintReadOnly')} />
        </>
      ) : visibleTasks.length === 0 ? (
        <>
          {(projectsListError || taskProjectsError) && (
            <div className="mb-2 space-y-1">
              {projectsListError && <ErrorText>{errorMessage(projectsListError)}</ErrorText>}
              {taskProjectsError && <ErrorText>{errorMessage(taskProjectsError)}</ErrorText>}
            </div>
          )}
          {tasks.data.length >= TASK_LIST_LIMIT && <p className="mb-2 text-xs text-muted-foreground">{t('truncated', { count: String(TASK_LIST_LIMIT) })}</p>}
          <Empty title={t('emptyProjectFilter')} hint={t('emptyProjectFilterHint')} />
        </>
      ) : (
        <>
          {(projectsListError || taskProjectsError || priorityBoardError) && (
            <div className="mb-2 space-y-1">
              {projectsListError && <ErrorText>{errorMessage(projectsListError)}</ErrorText>}
              {taskProjectsError && <ErrorText>{errorMessage(taskProjectsError)}</ErrorText>}
              {priorityBoardError && <ErrorText>{errorMessage(priorityBoardError)}</ErrorText>}
            </div>
          )}
          {tasks.data.length >= TASK_LIST_LIMIT && <p className="mb-2 text-xs text-muted-foreground">{t('truncated', { count: String(TASK_LIST_LIMIT) })}</p>}
          <DataTable
            stacked
            head={
              projectsActive
                ? [t('colTitle'), t('colProject'), t('colAssignee'), t('colPriority'), t('colStatus'), t('colDue'), t('colCreated'), ...(perms.tasks ? [t('colActions')] : [])]
                : [t('colTitle'), t('colAssignee'), t('colStatus'), t('colDue'), t('colCreated'), ...(perms.tasks ? [t('colActions')] : [])]
            }
          >
            {visibleTasks.map((task) => {
              const title = taskTitleText(task);
              const project = projectsActive ? projectByTask.get(task.id) : undefined;
              const taskProjectPlaceholderPending = taskProjectsQuery.isPlaceholderData && !project;
              const priorityMeta = projectsActive ? priorityByTask.get(task.id) : undefined;
              const boardStatus = project ? boardStatusByProject.get(project.id) : undefined;
              const dueLabel = formatTaskDueLabel(task.due, viewerTz);
              const overdue = isTaskOverdue({ due: task.due, status: task.status }, nowMs);
              const statusBusy = pendingStatusIds.has(task.id);
              const dueBusy = pendingDueIds.has(task.id);
              const priorityBusy = pendingPriorityIds.has(task.id);
              return (
                <TableRow
                  key={task.id}
                  data-testid="task-row"
                  data-task-id={task.id}
                  data-overdue={overdue ? 'true' : undefined}
                  data-selected={selected === task.id ? 'true' : undefined}
                  className={cn(selected === task.id ? 'bg-muted/60' : overdue && 'bg-destructive/5')}
                  data-vt-task-id={task.id}
                  onPointerEnter={(e) => {
                    if (e.pointerType === 'touch') return;
                    scheduleTaskPrefetch(task.id);
                  }}
                  onPointerLeave={() => cancelTaskPrefetch(task.id)}
                  onFocus={(e) => {
                    if (
                      typeof Node !== 'undefined' &&
                      e.relatedTarget instanceof Node &&
                      typeof e.currentTarget.contains === 'function' &&
                      e.currentTarget.contains(e.relatedTarget)
                    ) {
                      return;
                    }
                    const targetEl =
                      typeof Element !== 'undefined' && e.target instanceof Element ? e.target : null;
                    if (targetEl?.closest?.('[data-slot="popover-content"]')) return;
                    scheduleTaskPrefetch(task.id);
                  }}
                  onBlur={(e) => {
                    if (
                      typeof Node !== 'undefined' &&
                      e.relatedTarget instanceof Node &&
                      typeof e.currentTarget.contains === 'function' &&
                      e.currentTarget.contains(e.relatedTarget)
                    ) {
                      return;
                    }
                    cancelTaskPrefetch(task.id);
                  }}
                >
                  <TableCell>
                    <Link
                      to="/$slug/tasks/$id"
                      params={{ slug, id: task.id }}
                      onClickCapture={() => cancelTaskPrefetch(task.id)}
                      className="font-medium text-link hover:underline"
                    >
                      {title}
                    </Link>
                    {(task.checklist?.length ?? 0) > 0 && (
                      <TaskChecklistBadge
                        steps={task.checklist ?? []}
                        className="ml-2 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground"
                      />
                    )}
                    {task.tainted && (
                      <Badge variant="warning" className="ml-2" title={t('taintedHint')}>
                        {t('tainted')}
                      </Badge>
                    )}
                  </TableCell>
                  {projectsActive && (
                    <TableCell data-label={t('colProject')} data-testid="task-project-cell">
                      {project ? (
                        <Link
                          to="/$slug/projects/$id"
                          params={{ slug, id: project.id }}
                          data-testid="task-project-chip"
                          className="inline-flex max-w-44 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <Badge variant="outline" className="max-w-full hover:bg-muted">
                            <span className="truncate">{project.name}</span>
                          </Badge>
                        </Link>
                      ) : taskProjectsPending || taskProjectsError || taskProjectPlaceholderPending ? (
                        <span className="text-xs text-subtle-foreground" aria-hidden="true">
                          ...
                        </span>
                      ) : (
                        <span className="text-xs text-subtle-foreground">-</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell data-label={t('colAssignee')} className="text-sm text-muted-foreground">{positionTitle(chart.data, task.assigneePositionId, rootAssignee, t('unknownPosition'))}</TableCell>
                  {projectsActive && (
                    <TableCell data-label={t('colPriority')} data-testid="task-priority-cell">
                      {taskProjectsPending || taskProjectsError || taskProjectPlaceholderPending ? (
                        <span className="text-xs text-subtle-foreground" aria-hidden="true">
                          ...
                        </span>
                      ) : !project ? (
                        <span className="text-xs text-subtle-foreground">
                          <span aria-hidden="true">-</span>
                          <span className="sr-only">{t('priorityNoProject')}</span>
                        </span>
                      ) : !priorityBoardSet.has(project.id) ? (
                        <span className="text-xs text-subtle-foreground">
                          <span aria-hidden="true">-</span>
                          <span className="sr-only">{t('priorityBoardLimit')}</span>
                        </span>
                      ) : boardStatus === 'pending' || boardStatus === 'error' ? (
                        <span className="text-xs text-subtle-foreground" aria-hidden="true">
                          ...
                        </span>
                      ) : !priorityMeta || boardStatus === 'module_off' ? (
                        <span className="text-xs text-subtle-foreground">
                          <span aria-hidden="true">-</span>
                          <span className="sr-only">{t('priorityBoardLimit')}</span>
                        </span>
                      ) : perms.tasks && !priorityMeta.archived ? (
                        <div className="flex min-w-0 items-center gap-1.5">
                          {priorityMeta.priority !== 'none' && (
                            <ProjectIcon
                              name={PRIORITY_ICON_NAME[priorityMeta.priority]}
                              className={cn(
                                'size-3.5 shrink-0',
                                priorityMeta.priority === 'urgent'
                                  ? 'text-destructive'
                                  : priorityMeta.priority === 'high'
                                    ? 'text-warning'
                                    : priorityMeta.priority === 'medium'
                                      ? 'text-primary'
                                      : 'text-muted-foreground',
                              )}
                            />
                          )}
                          <NativeSelect
                            aria-label={t('priorityAria', { title })}
                            data-testid="task-inline-priority"
                            disabled={priorityBusy}
                            aria-busy={priorityBusy || undefined}
                            value={priorityMeta.priority}
                            onChange={(e) => {
                              const nextPriority = e.target.value as ProjectTaskPriority;
                              if (nextPriority === priorityMeta.priority) return;
                              inlinePriorityMutation.mutate({
                                payload: {
                                  projectId: priorityMeta.projectId,
                                  taskId: task.id,
                                  priority: nextPriority,
                                  idempotencyKey: crypto.randomUUID(),
                                },
                                guard: captureInlineTaskGuard(activeQueryClient),
                              });
                            }}
                            className="min-w-0 max-w-full max-sm:w-full"
                          >
                            {PROJECT_TASK_PRIORITIES.map((value) => (
                              <NativeSelectOption key={value} value={value}>
                                {t(`priority.${value}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      ) : priorityMeta.priority === 'none' ? (
                        <span className="text-xs text-subtle-foreground">{t('priority.none')}</span>
                      ) : (
                        <Badge variant={PRIORITY_BADGE_VARIANT[priorityMeta.priority]} className="gap-1" data-testid="task-priority-badge">
                          <ProjectIcon name={PRIORITY_ICON_NAME[priorityMeta.priority]} className="size-3 shrink-0" />
                          <span>{t(`priority.${priorityMeta.priority}`)}</span>
                        </Badge>
                      )}
                    </TableCell>
                  )}
                  <TableCell data-label={t('colStatus')} data-testid="task-status-cell">
                    {perms.tasks ? (
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', STATUS_DOT_CLASS[task.status as TaskStatus] ?? STATUS_DOT_CLASS.todo)} />
                        <NativeSelect
                          aria-label={t('statusAria', { title })}
                          data-testid="task-inline-status"
                          disabled={statusBusy || dueBusy}
                          aria-busy={statusBusy || dueBusy || undefined}
                          value={task.status}
                          onChange={(e) => {
                            const nextStatus = e.target.value as TaskStatus;
                            if (nextStatus === task.status) return;
                            inlineStatusMutation.mutate({
                              payload: {
                                id: task.id,
                                status: nextStatus,
                                idempotencyKey: crypto.randomUUID(),
                              },
                              guard: captureInlineTaskGuard(activeQueryClient),
                            });
                          }}
                          className="min-w-36 max-w-full max-sm:w-full"
                        >
                          {TASK_STATUSES.map((value) => (
                            <NativeSelectOption key={value} value={value}>
                              {t(`status.${value}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    ) : (
                      <Badge variant={taskStatusVariant(task.status as TaskStatus)}>{t(`status.${task.status}`)}</Badge>
                    )}
                  </TableCell>
                  <TableCell data-label={t('colDue')} data-testid="task-due-cell">
                    {perms.tasks ? (
                      <InlineDuePopover
                        task={task}
                        timeZone={viewerTz}
                        dueLabel={dueLabel}
                        overdue={overdue}
                        pending={dueBusy || statusBusy}
                        onSave={(nextDay) => {
                          const nextDue = nextDay ? taskDueFromDay(nextDay, viewerTz) : null;
                          if (nextDay && nextDue === null) return;
                          inlineDueMutation.mutate({
                            payload: {
                              id: task.id,
                              due: nextDue,
                              ...taskRevisionPrecondition(task.revision),
                              idempotencyKey: crypto.randomUUID(),
                            },
                            guard: captureInlineTaskGuard(activeQueryClient),
                          });
                        }}
                      />
                    ) : (
                      <span
                        className={cn(
                          'inline-flex flex-wrap items-center gap-1.5 text-xs tabular-nums',
                          overdue ? 'font-medium text-destructive' : dueLabel ? 'text-muted-foreground' : 'text-subtle-foreground',
                        )}
                      >
                        <span>{dueLabel || t('noDueDate')}</span>
                        {overdue && (
                          <Badge variant="destructive" className="px-1.5 py-0 text-xs" data-testid="task-overdue-badge">
                            {t('overdue')}
                          </Badge>
                        )}
                      </span>
                    )}
                  </TableCell>
                  <TableCell data-label={t('colCreated')} className="text-xs text-muted-foreground tabular-nums">{f.dateTime(task.createdAt)}</TableCell>
                  {perms.tasks && (
                    <TableCell>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('editRow', { title })}
                        onClick={() => {
                          cancelTaskPrefetch(task.id);
                          setPanel({ kind: 'edit', id: task.id });
                        }}
                      >
                        {t('edit')}
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
          </DataTable>
        </>
      )}
      <p className="mt-4 text-xs text-subtle-foreground" data-testid="tasks-shortcuts">
        {t(perms.tasks ? 'shortcuts' : 'shortcutsReadOnly')}
      </p>
    </div>
  );
}

export function TaskDetailPage() {
  const { slug, id } = useParams({ strict: false }) as { slug: string; id: string };
  const t = useTranslations('tasks');
  const org = useQuery(orpc.org.get.queryOptions());
  const chart = useQuery(orpc.chart.get.queryOptions());
  const detail = useQuery(orpc.tasks.get.queryOptions({ input: { id } }));
  const recurrenceQuery = useQuery({
    ...orpc.projects.getTaskRecurrence.queryOptions({ input: { taskId: id } }),
    enabled: projectsInstalled(),
    retry: false,
  });
  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds: [id] } }),
    enabled: projectsInstalled(),
    retry: false,
  });
  const perms = agentPermissions(org.data?.role);

  const back = (
    <Link to="/$slug/tasks" params={{ slug }} className="text-sm text-link hover:underline">
      {t('back')}
    </Link>
  );
  if (detail.isPending) {
    return (
      <div className="space-y-3">
        {back}
        <PageSkeleton body="list" />
      </div>
    );
  }
  if (detail.error) {
    return (
      <div className="space-y-3">
        {back}
        <ErrorText>{errorMessage(detail.error)}</ErrorText>
      </div>
    );
  }

  return (
    <TaskDetailWorkspace
      key={detail.data.task.id}
      slug={slug}
      detail={detail.data}
      org={org.data}
      chart={chart.data}
      perms={perms}
      projectEntry={taskProjectsQuery.data?.[0] ?? null}
      projectRecurrence={recurrenceQuery.data ?? null}
    />
  );
}
