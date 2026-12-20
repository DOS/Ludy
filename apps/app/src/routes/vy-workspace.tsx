// SPDX-License-Identifier: AGPL-3.0-only
import { useTranslations } from 'use-intl';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { useState } from 'react';
import { flushSync } from 'react-dom';
import { PageHeader } from '../components/ui.tsx';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { orpc } from '../lib/api.ts';
import { OPEN_TASK_STATUSES } from '../lib/agents.ts';
import { useOrgPermissions } from '../lib/permissions.ts';

import { VyTasksRail, type TaskItem, type TaskStatus } from '../components/vy/vy-tasks-rail.tsx';
import { VyTaskDetailDialog } from '../components/vy/vy-task-detail-dialog.tsx';
import { CoworkerChatPanel, type CoworkerChatStarterPrompt } from '../components/coworker-chat-drawer.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { todayPath } from '../lib/today.ts';
import { getVyDockSuggestions } from '../lib/vy-floating-dock.ts';
import { HR_WATCH_ID_PREFIX, hrWatchesToTasks, safeHrHref } from '../lib/vy-hr-watches.ts';

function mapTaskStatus(status: string): TaskStatus {
  if (status === 'in_review') return 'readyForReview';
  if (status === 'waiting') return 'tracking';
  if (status === 'todo') return 'needsInput';
  if (status === 'in_progress') return 'inProgress';
  return 'all'; // Fallback
}

export function VyWorkspacePage() {
  const t = useTranslations('vyWorkspace');
  const tDock = useTranslations('nav.vyDock');
  const coworkerNames = useCoworkerNames();
  const gmName = coworkerNames.gm;
  const tFeed = useTranslations('hrEmployees.actionFeed');
  const tHr = useTranslations('vyWorkspace.hrWatches');
  const navigate = useNavigate();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const me = useQuery(orpc.me.get.queryOptions());
  const orgEntry = me.data?.orgs.find((o) => o.slug === slug);
  const orgId = orgEntry?.orgId ?? '';
  const roleHere = orgEntry?.role;
  
  const { orgDetail, canUseVy } = useOrgPermissions(Boolean(orgId));
  const permissionsLoaded = orgDetail.isSuccess;
  
  const aiMeter = useQuery({ ...orpc.ai.meter.queryOptions({ input: {} }), enabled: Boolean(orgId) });
  
  const [filter, setFilter] = useState<TaskStatus>('all');
  const [selectedTask, setSelectedTask] = useState<TaskItem | null>(null);

  const tasksQuery = useQuery({
    ...orpc.tasks.list.queryOptions({ input: { mine: true, status: [...OPEN_TASK_STATUSES] } }),
    refetchInterval: 60000,
    enabled: Boolean(orgId),
  });

  const realTasks: TaskItem[] = (tasksQuery.data ?? []).map(task => ({
    id: task.id,
    title: task.title,
    status: mapTaskStatus(task.status),
    timestamp: task.createdAt ? f.dateTime(task.createdAt) : t('today'),
    sourceRecords: [],
    planSteps: task.checklist ? task.checklist.map(c => c.text) : [],
  }));

  // Ly's HR watches (#9729): deterministic, zero model calls, scoped by the server to owners, admins and L1 managers.
  useModulesVersion();
  let modules: readonly string[] = [];
  try {
    modules = installedModules();
  } catch {
    modules = [];
  }
  const hrInstalled = modules.includes('hr');
  const starterPrompts: readonly CoworkerChatStarterPrompt[] = getVyDockSuggestions({
    pathname: `/${slug}/vy`,
    appId: null,
    modules,
    role: roleHere,
  }).map((item) => ({
    id: item.id,
    label: tDock(item.labelKey as never),
    prompt: tDock(item.promptKey as never),
  }));
  const hrFeedQuery = useQuery({
    ...orpc.hr.today.actionFeed.queryOptions({ input: { windowDays: 30 } }),
    enabled: Boolean(orgId) && hrInstalled,
    refetchInterval: 5 * 60 * 1000,
    retry: false,
  });
  const hrTasks: TaskItem[] =
    hrInstalled && hrFeedQuery.data
      ? hrWatchesToTasks(hrFeedQuery.data.items, {
          ownerName: coworkerNames.finance,
          title: (id) => tFeed(`items.${id}`),
          count: (count) => tFeed('itemCount', { count }),
          due: (date) => tHr('due', { date: f.date(date) }),
          noDue: tHr('noDue'),
          sourceType: tHr('sourceType'),
          openStep: tHr('openStep'),
        })
      : [];

  const allTasks = [...realTasks, ...hrTasks];
  const filteredTasks = filter === 'all'
    ? allTasks
    : allTasks.filter(t => t.status === filter);

  // Strict cross-org state isolation
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setFilter('all');
    setSelectedTask(null);
  }

  // Opens a rail item: an HR watch goes to its validated in-app HR screen in this org, anything else to its task.
  const openTask = (id: string) => {
    const isHrWatch = id.startsWith(HR_WATCH_ID_PREFIX);
    const hrTask = isHrWatch ? (hrTasks.find((task) => task.id === id) ?? (selectedTask?.id === id ? selectedTask : undefined)) : undefined;
    const hrHref = hrTask?.href ? safeHrHref(hrTask.href) : null;
    const go = () => {
      setSelectedTask(null);
      // An HR watch never falls through to the task route, even when a refetch dropped it.
      if (isHrWatch) {
        if (hrHref !== null) void navigate({ href: todayPath(slug, hrHref) });
        return;
      }
      void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
    };
    if (typeof window !== 'undefined' && typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(() => {
        flushSync(go);
      });
    } else {
      go();
    }
  };

  // One click on an HR watch opens its HR screen (the rail already runs the view transition); other items open their detail.
  const openRailItem = (task: TaskItem) => {
    if (!task.id.startsWith(HR_WATCH_ID_PREFIX)) {
      setSelectedTask(task);
      return;
    }
    const hrHref = task.href ? safeHrHref(task.href) : null;
    if (hrHref !== null) void navigate({ href: todayPath(slug, hrHref) });
  };

  const handleApprove = openTask;
  const handleStart = openTask;

  return (
    <div
      data-testid="vy-workspace-page"
      className="flex h-[calc(100dvh-3.75rem)] min-h-0 flex-col overflow-hidden bg-background md:h-[calc(100dvh-3rem)] lg:flex-row"
    >
      {/* Main chat / stream area */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 border-b border-border/80 px-4 pt-4 md:px-6">
          <div className="mx-auto w-full max-w-4xl">
            <PageHeader
              title={t('title', { name: gmName })}
              subtitle={t('activeStatus', { name: gmName })}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-4 md:px-6">
          <div className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col">
            {orgId ? (
              <CoworkerChatPanel
                key={orgId}
                orgId={orgId}
                slug={slug}
                open={true}
                canUseVy={canUseVy}
                permissionsLoaded={permissionsLoaded}
                aiMeter={aiMeter.data}
                embedded={true}
                layout="workspace"
                starterPrompts={starterPrompts}
                hideComposer={false}
              />
            ) : null}
          </div>
        </div>
      </div>

      {/* Unified Right-hand Rail */}
      <VyTasksRail
        filter={filter}
        onFilterChange={setFilter}
        tasks={filteredTasks}
        onSelectTask={openRailItem}
      />

      <VyTaskDetailDialog
        open={!!selectedTask}
        onOpenChange={(open) => !open && setSelectedTask(null)}
        task={selectedTask}
        onApprove={handleApprove}
        onStart={handleStart}
      />
    </div>
  );
}
