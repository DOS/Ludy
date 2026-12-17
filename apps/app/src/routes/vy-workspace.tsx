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

  const filteredTasks = filter === 'all' 
    ? realTasks 
    : realTasks.filter(t => t.status === filter);

  // Strict cross-org state isolation
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setFilter('all');
    setSelectedTask(null);
  }

  const handleApprove = (id: string) => {
    // Navigate to the real task detail flow
    if (typeof window !== 'undefined' && typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(() => {
        flushSync(() => {
          setSelectedTask(null);
          void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
        });
      });
    } else {
      setSelectedTask(null);
      void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
    }
  };

  const handleStart = (id: string) => {
    if (typeof window !== 'undefined' && typeof document !== 'undefined' && 'startViewTransition' in document && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(() => {
        flushSync(() => {
          setSelectedTask(null);
          void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
        });
      });
    } else {
      setSelectedTask(null);
      void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
    }
  };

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
        onSelectTask={setSelectedTask}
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
