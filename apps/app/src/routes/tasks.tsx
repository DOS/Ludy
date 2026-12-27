// Team tasks (ADR-0029, issue #258): work given to positions of the chart, held by members or AI agents. Every member
// reads them; owners, admins and members give work, comment and change status. A task made from untrusted content
// (an email, a run that read one) is marked, so nobody acts on it unchecked.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { PROJECT_TASK_MAP_LIMIT, type FilterAst, type SavedViewSort } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { TaskChecklistBadge } from '../components/task-checklist.tsx';
import { EditTaskPanel, NewTaskPanel } from '../components/task-panel.tsx';
import { TaskFilterBar } from '../components/task-filter-bar.tsx';
import { DirectMeetingLink, TaskDetailWorkspace } from '../components/tasks/task-detail-workspace.tsx';
import { DataTable, Empty, ErrorText, ListSkeleton, LoadError, PageHeader, PageSkeleton } from '../components/ui.tsx';
import { ViewTabs, type ViewState } from '../components/view-tabs.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { OPEN_TASK_STATUSES, TASK_LIST_LIMIT, agentPermissions, type TaskFilter, type TasksSearch } from '../lib/agents.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { filterTasksByProject, projectsInstalled, taskProjectMap, taskProjectOptions } from '../lib/projects.ts';
import { myWorkShortcut, stepSelection } from '../lib/my-work.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { withSearch } from '../lib/search.ts';
import { EMPTY_TASK_FILTER, astToTaskFilter, taskFilterToAst, type TaskFilterState } from '../lib/task-filter.ts';
import { taskTitleText } from '../lib/task-title.ts';
import { useDebounced } from '../lib/use-debounced.ts';

type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;

export { DirectMeetingLink };

function statusVariant(status: string): 'success' | 'warning' | 'outline' | 'secondary' {
  if (status === 'done') return 'success';
  if (status === 'waiting' || status === 'in_review') return 'warning';
  if (status === 'cancelled') return 'outline';
  return 'secondary';
}

function positionTitle(chart: Chart | undefined, id: string | null, root: string, unknown: string): string {
  if (id === null) return root;
  return chart?.positions.find((p) => p.id === id)?.title ?? unknown;
}

export function TasksPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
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
  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds } }),
    enabled: hasProjectsModule && !isModuleOff(projectsQuery.error) && taskIds.length > 0,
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
  const waitingProjectFilter = projectFilter !== '' && taskProjectsPending;
  const projectFilterError = projectFilter !== '' ? taskProjectsError : null;
  const visibleTasks = useMemo(
    () => (projectsActive ? filterTasksByProject(tasks.data ?? [], projectByTask, projectFilter) : (tasks.data ?? [])),
    [projectsActive, tasks.data, projectByTask, projectFilter],
  );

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
          {(projectsListError || taskProjectsError) && (
            <div className="mb-2 space-y-1">
              {projectsListError && <ErrorText>{errorMessage(projectsListError)}</ErrorText>}
              {taskProjectsError && <ErrorText>{errorMessage(taskProjectsError)}</ErrorText>}
            </div>
          )}
          {tasks.data.length >= TASK_LIST_LIMIT && <p className="mb-2 text-xs text-muted-foreground">{t('truncated', { count: String(TASK_LIST_LIMIT) })}</p>}
          <DataTable
            stacked
            head={
              projectsActive
                ? [t('colTitle'), t('colProject'), t('colAssignee'), t('colStatus'), t('colCreated'), ...(perms.tasks ? [t('colActions')] : [])]
                : [t('colTitle'), t('colAssignee'), t('colStatus'), t('colCreated'), ...(perms.tasks ? [t('colActions')] : [])]
            }
          >
            {visibleTasks.map((task) => {
              const project = projectsActive ? projectByTask.get(task.id) : undefined;
              return (
                <TableRow key={task.id} data-testid="task-row" data-task-id={task.id} data-selected={selected === task.id ? 'true' : undefined} className={selected === task.id ? 'bg-muted/60' : undefined} data-vt-task-id={task.id}>
                  <TableCell>
                    <Link to="/$slug/tasks/$id" params={{ slug, id: task.id }} className="font-medium text-link hover:underline">
                      {taskTitleText(task)}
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
                      ) : taskProjectsPending || taskProjectsError ? (
                        <span className="text-xs text-subtle-foreground" aria-hidden="true">
                          ...
                        </span>
                      ) : (
                        <span className="text-xs text-subtle-foreground">-</span>
                      )}
                    </TableCell>
                  )}
                  <TableCell data-label={t('colAssignee')} className="text-sm text-muted-foreground">{positionTitle(chart.data, task.assigneePositionId, rootAssignee, t('unknownPosition'))}</TableCell>
                  <TableCell>
                    <Badge variant={statusVariant(task.status)}>{t(`status.${task.status}`)}</Badge>
                  </TableCell>
                  <TableCell data-label={t('colCreated')} className="text-xs text-muted-foreground tabular-nums">{f.dateTime(task.createdAt)}</TableCell>
                  {perms.tasks && (
                    <TableCell>
                      <Button type="button" variant="ghost" size="sm" aria-label={t('editRow', { title: taskTitleText(task) })} onClick={() => setPanel({ kind: 'edit', id: task.id })}>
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
