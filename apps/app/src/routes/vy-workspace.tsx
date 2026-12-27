// SPDX-License-Identifier: AGPL-3.0-only
// Full-page Vy home workspace (/$slug/vy) with Claude-Duet layout (#10889):
// calm collapsible Today Brief card + CoworkerChatPanel in main stream, upgraded Tasks rail on the right.
// Core Today Brief and Tasks rail work 100% deterministically when AI is off or canUseVy === false.
import { useCallback, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { COWORKER_ROSTER, type TodayCoworkers, type TodayItem } from '@ludy/kernel-contract';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { orpc } from '../lib/api.ts';
import { createOrgScopedKeepPreviousData } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { OPEN_TASK_STATUSES } from '../lib/agents.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { useFormat } from '../i18n/provider.tsx';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { useVyBriefCollapsed } from '../lib/shell-cache.ts';
import { todayPath } from '../lib/today.ts';
import { getVyDockSuggestions } from '../lib/vy-floating-dock.ts';
import { HR_WATCH_ID_PREFIX, hrWatchesToTasks, safeHrHref } from '../lib/vy-hr-watches.ts';
import {
  buildVyRailItems,
  safeTodayHref,
  type VyRailFilter,
  type VyRailItem,
} from '../lib/vy-today.ts';
import { VyTasksRail, type TaskItem, type TaskStatus } from '../components/vy/vy-tasks-rail.tsx';
import { VyTaskDetailDialog } from '../components/vy/vy-task-detail-dialog.tsx';
import { VyTodayBriefCard } from '../components/vy/vy-today-brief-card.tsx';
import { ScreenTitle } from '../components/ui.tsx';
import { CoworkerChatPanel, type CoworkerChatStarterPrompt } from '../components/coworker-chat-drawer.tsx';

const EMPTY_TODAY_ITEMS: readonly TodayItem[] = [];

function mapTaskStatus(status: string): TaskStatus {
  if (status === 'in_review') return 'readyForReview';
  if (status === 'waiting') return 'tracking';
  if (status === 'todo') return 'needsInput';
  if (status === 'in_progress') return 'inProgress';
  return 'all';
}

export function VyWorkspacePage() {
  const t = useTranslations('vyWorkspace');
  const tc = useTranslations('common');
  const tToday = useTranslations('today');
  const tTodayItems = useTranslations('today.items');
  const tDock = useTranslations('nav.vyDock');
  const coworkerNames = useCoworkerNames();
  const gmName = coworkerNames.gm;
  const tFeed = useTranslations('hrEmployees.actionFeed');
  const tHr = useTranslations('vyWorkspace.hrWatches');
  const navigate = useNavigate();
  const f = useFormat();
  const live = useStreamLive();
  const every = pollEvery(live, 60_000, SAFETY_POLL_MS);
  const { slug } = useParams({ strict: false }) as { slug: string };
  const activeQueryClient = useQueryClient();
  const keepPreviousOrgData = useMemo(
    () => createOrgScopedKeepPreviousData(activeQueryClient, slug, getCurrentOrg),
    [activeQueryClient, slug],
  );
  const me = useQuery({ ...orpc.me.get.queryOptions(), staleTime: 60_000 });
  const orgEntry = me.data?.orgs.find((o) => o.slug === slug);
  const orgId = orgEntry?.orgId ?? '';
  const roleHere = orgEntry?.role;

  const { orgDetail, canUseVy } = useOrgPermissions(Boolean(orgId));
  const permissionsLoaded = orgDetail.isSuccess;

  const aiMeter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: {} }),
    enabled: Boolean(orgId),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: every,
  });

  const [filter, setFilter] = useState<VyRailFilter>('all');
  const [selectedTask, setSelectedTask] = useState<TaskItem | null>(null);
  const [briefCollapsed, setBriefCollapsed] = useVyBriefCollapsed();
  // Respect an already-persisted expanded preference across reloads/remounts (default is collapsed=true).
  const [briefPinnedOpen, setBriefPinnedOpen] = useState(() => !briefCollapsed);

  // Strict cross-org state isolation when slug changes.
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setFilter('all');
    setSelectedTask(null);
    setBriefPinnedOpen(!briefCollapsed);
  }

  const handleToggleBrief = useCallback(
    (nextCollapsed: boolean) => {
      setBriefPinnedOpen(!nextCollapsed);
      setBriefCollapsed(nextCollapsed);
    },
    [setBriefCollapsed],
  );

  const handleChatActivity = useCallback(() => {
    if (!briefPinnedOpen && !briefCollapsed) {
      setBriefCollapsed(true);
    }
  }, [briefPinnedOpen, briefCollapsed, setBriefCollapsed]);

  const todayQuery = useQuery({
    ...orpc.today.list.queryOptions(),
    staleTime: 30_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: every,
    enabled: Boolean(orgId),
  });

  const tasksQuery = useQuery({
    ...orpc.tasks.list.queryOptions({ input: { mine: true, status: [...OPEN_TASK_STATUSES] } }),
    staleTime: 30_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: every,
    enabled: Boolean(orgId),
  });

  const realTasks: TaskItem[] = useMemo(
    () =>
      (Array.isArray(tasksQuery.data) ? tasksQuery.data : []).map((task) => ({
        id: task.id,
        title: task.title,
        status: mapTaskStatus(task.status),
        timestamp: task.createdAt ? f.dateTime(task.createdAt) : t('today'),
        sourceRecords: [],
        planSteps: task.checklist ? task.checklist.map((c) => c.text) : [],
      })),
    [tasksQuery.data, f, t],
  );

  // Ly's HR watches (#9729): deterministic, zero model calls, scoped by the server to owners, admins and L1 managers.
  useModulesVersion();
  let modules: readonly string[] = [];
  try {
    modules = installedModules();
  } catch {
    modules = [];
  }
  const hrInstalled = modules.includes('hr');
  const financeOn = modules.includes('finance');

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

  const hrTasks: TaskItem[] = useMemo(
    () =>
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
        : [],
    [hrInstalled, hrFeedQuery.data, coworkerNames.finance, tFeed, tHr, f],
  );

  const resolveTodayTitle = useCallback(
    (item: TodayItem): string => {
      const params = item.title.params ?? {};
      const translate = tTodayItems as unknown as {
        raw: (key: string) => unknown;
        (key: string, values: Record<string, string | number>): string;
      };
      try {
        if (typeof translate.raw(item.title.key) === 'string') {
          const text = translate(item.title.key, params);
          if (!text.endsWith(item.title.key)) return text;
        }
      } catch {
        // Not a message of the catalog.
      }
      return tToday(`fallback.${item.kind}`);
    },
    [tToday, tTodayItems],
  );

  const todayItems = Array.isArray(todayQuery.data?.items) ? todayQuery.data.items : EMPTY_TODAY_ITEMS;
  const coworkers: TodayCoworkers = useMemo(
    () => ({
      gm: todayQuery.data?.coworkers?.gm || gmName || COWORKER_ROSTER.gm,
      finance: todayQuery.data?.coworkers?.finance || coworkerNames.finance || COWORKER_ROSTER.finance,
      sales: todayQuery.data?.coworkers?.sales || coworkerNames.sales || COWORKER_ROSTER.sales,
      marketing: todayQuery.data?.coworkers?.marketing || coworkerNames.marketing || COWORKER_ROSTER.marketing,
    }),
    [todayQuery.data?.coworkers, gmName, coworkerNames.finance, coworkerNames.sales, coworkerNames.marketing],
  );

  const railItems = useMemo(
    () =>
      buildVyRailItems({
        slug,
        todayItems,
        coworkers,
        tasks: realTasks,
        hrWatches: hrTasks,
        resolveTodayTitle,
        formatMoney: (amount, currency) => f.money(amount, currency),
        formatDate: (iso) => f.date(iso),
        formatDateTime: (iso) => f.dateTime(iso),
        todayLabel: t('today'),
        dueLabel: (when) => tToday('due', { when }),
      }),
    [slug, todayItems, coworkers, realTasks, hrTasks, resolveTodayTitle, f, t, tToday],
  );

  const openTask = (id: string) => {
    const isHrWatch = id.startsWith(HR_WATCH_ID_PREFIX);
    const hrTask = isHrWatch
      ? (hrTasks.find((task) => task.id === id) ?? (selectedTask?.id === id ? selectedTask : undefined))
      : undefined;
    const hrHref = hrTask?.href ? safeHrHref(hrTask.href) : null;
    const go = () => {
      setSelectedTask(null);
      if (isHrWatch) {
        if (hrHref !== null) void navigate({ href: todayPath(slug, hrHref) });
        return;
      }
      void navigate({ to: '/$slug/tasks/$id', params: { slug, id } });
    };
    if (
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      'startViewTransition' in document &&
      !window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      document.startViewTransition(() => {
        flushSync(go);
      });
    } else {
      go();
    }
  };

  // One click on a Today item or HR watch navigates to its validated in-app screen; user tasks open their detail dialog.
  const openRailItem = (item: VyRailItem) => {
    if (item.source === 'hrWatch') {
      const prefix = `/${encodeURIComponent(slug)}`;
      const relative = item.href?.startsWith(`${prefix}/`) ? item.href.slice(prefix.length) : item.href;
      const safe = relative ? safeHrHref(relative) : null;
      if (safe !== null) {
        void navigate({ href: todayPath(slug, safe) });
      }
      return;
    }
    if (item.source === 'today') {
      if (item.href && safeTodayHref(item.href) !== null) {
        void navigate({ href: item.href });
      }
      return;
    }
    if (item.task) {
      setSelectedTask(item.task);
    }
  };

  const aiOn = aiMeter.data ? aiMeter.data.aiOn && aiMeter.data.state !== 'stop' : false;

  return (
    <div
      data-testid="vy-workspace-page"
      className="flex h-[calc(100dvh-3.75rem)] min-h-0 flex-col overflow-hidden bg-background md:h-[calc(100dvh-3rem)] lg:flex-row"
    >
      <ScreenTitle name={t('title', { name: gmName })} />
      {/* Main Duet canvas: calm Today Brief card + CoworkerChatPanel */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="shrink-0 px-4 pt-2 md:px-6">
          <div className="mx-auto w-full max-w-4xl">
            <VyTodayBriefCard
              key={orgId || slug}
              slug={slug}
              userName={me.data?.displayName ?? undefined}
              orgName={orgEntry?.name}
              gmName={coworkers.gm}
              canUseVy={canUseVy}
              aiOn={aiOn}
              todayItems={todayItems}
              coworkers={coworkers}
              todayPending={(!orgId && me.isPending) || (Boolean(orgId) && todayQuery.isPending)}
              todayError={todayQuery.isError ? todayQuery.error : undefined}
              openTaskCount={realTasks.length}
              financeOn={financeOn}
              resolveTodayTitle={resolveTodayTitle}
              collapsed={briefCollapsed}
              onToggleCollapsed={handleToggleBrief}
            />
          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 py-1.5 md:px-6 md:py-2">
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
                onChatActivity={handleChatActivity}
              />
            ) : me.isPending ? (
              <div
                aria-busy="true"
                data-testid="vy-workspace-chat-skeleton"
                className="flex min-h-0 flex-1 flex-col justify-between rounded-2xl border border-border/60 bg-card/40 p-4"
              >
                <span className="sr-only">{tc('loading')}</span>
                <div className="space-y-3">
                  <Skeleton className="h-5 w-48" />
                  <Skeleton className="h-4 w-72 max-w-full" />
                </div>
                <Skeleton className="h-12 w-full rounded-xl" />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Unified Right-hand Tasks Rail */}
      <VyTasksRail
        key={orgId || slug}
        filter={filter}
        onFilterChange={setFilter}
        items={railItems}
        isPending={(!orgId && me.isPending) || (Boolean(orgId) && (todayQuery.isPending || tasksQuery.isPending))}
        onSelectItem={openRailItem}
      />

      <VyTaskDetailDialog
        open={!!selectedTask}
        onOpenChange={(open) => !open && setSelectedTask(null)}
        task={selectedTask}
        onApprove={openTask}
        onStart={openTask}
      />
    </div>
  );
}
