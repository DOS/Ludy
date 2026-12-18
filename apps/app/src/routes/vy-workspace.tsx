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
import { CoworkerChatPanel } from '../components/coworker-chat-drawer.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { todayPath } from '../lib/today.ts';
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
  const coworkerNames = useCoworkerNames();
  const gmName = coworkerNames.gm;
  const tFeed = useTranslations('hrEmployees.actionFeed');
  const tHr = useTranslations('vyWorkspace.hrWatches');
  const navigate = useNavigate();
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const me = useQuery(orpc.me.get.queryOptions());
  const orgId = me.data?.orgs.find((o) => o.slug === slug)?.orgId ?? '';
  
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
  let hrInstalled = false;
  try {
    hrInstalled = installedModules().includes('hr');
  } catch {
    hrInstalled = false;
  }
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
    <div className="flex flex-col lg:flex-row h-full overflow-hidden bg-background">
      {/* Main chat / stream area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <PageHeader title={t('title', { name: gmName })} />
        
        <div className="flex-1 overflow-y-auto p-4 flex flex-col">
          <div className="text-center text-sm text-muted-foreground mt-10 mb-6">
            {t('activeStatus', { name: gmName })}
          </div>
          
          <div className="flex-1 max-w-4xl mx-auto w-full flex flex-col justify-end">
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
