// SPDX-License-Identifier: AGPL-3.0-only
// Full-page Vy Workspace v2 Slice 1 (/$slug/vy, #13277, docs/plan/vy-workspace-v2.md):
// 3-column AI Coworker Command Center shell with collapsible Left Vy Sidebar (threads & shortcuts),
// pure full-height center conversation stream + slim Today strip + slim pill composer, and Right Tasks Rail.
// Core shortcuts, Today strip, and Tasks rail work 100% deterministically when AI is off or canUseVy === false.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { COWORKER_ROSTER, type TodayCoworkers, type TodayItem } from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { orpc } from '../lib/api.ts';
import { useAppRailCollapsed } from '../lib/app-rail-prefs.ts';
import { getConfig } from '../lib/auth.ts';
import type { CoworkerThreadView } from '../lib/coworker-chat.ts';
import { createOrgScopedKeepPreviousData } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { OPEN_TASK_STATUSES, aiConnectionsVisible } from '../lib/agents.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { useOrgPermissions } from '../lib/permissions.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { useFormat } from '../i18n/provider.tsx';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import {
  toggleVyPinnedThreadId,
  useVyBriefCollapsed,
  useVyLeftSidebarOpen,
  useVyPinnedThreadIds,
  useVyRightPanelOpen,
} from '../lib/shell-cache.ts';
import { todayPath } from '../lib/today.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { getVyDockSuggestions } from '../lib/vy-floating-dock.ts';
import { HR_WATCH_ID_PREFIX, hrWatchesToTasks, safeHrHref } from '../lib/vy-hr-watches.ts';
import {
  buildVyRailItems,
  safeTodayHref,
  type VyRailFilter,
  type VyRailItem,
} from '../lib/vy-today.ts';
import { VyLeftSidebar } from '../components/vy/vy-left-sidebar.tsx';
import { VyTasksRail, type TaskItem, type TaskStatus } from '../components/vy/vy-tasks-rail.tsx';
import { VyTaskDetailDialog } from '../components/vy/vy-task-detail-dialog.tsx';
import { VyTodayBriefCard } from '../components/vy/vy-today-brief-card.tsx';
import { ScreenTitle } from '../components/ui.tsx';
import {
  CoworkerChatPanel,
  type CoworkerChatStarterPrompt,
  type CoworkerChatThreadsSnapshot,
} from '../components/coworker-chat-drawer.tsx';

const EMPTY_TODAY_ITEMS: readonly TodayItem[] = [];
const EMPTY_THREADS_SNAPSHOT: CoworkerChatThreadsSnapshot = Object.freeze({
  threads: Object.freeze([]),
  isLoading: false,
  isError: false,
  error: null,
  canCreate: false,
});

export const VY_DESKTOP_WIDE_MIN_PX = 1280;
export const VY_DESKTOP_COMPACT_MIN_PX = 1024;
// AppRail occupies 56px collapsed or 200px expanded; xl Left Sidebar (244px) + Right Rail (352px) + 520px min center = 1116px.
const APP_RAIL_COLLAPSED_WIDTH_PX = 56;
const APP_RAIL_EXPANDED_WIDTH_PX = 200;
const VY_WIDE_AVAILABLE_MIN_PX = 244 + 352 + 520;

export interface VyWorkspaceLayoutInput {
  viewportWidth: number;
  leftPrefOpen: boolean;
  rightPrefOpen: boolean;
  /** On compact desktop (1024-1279px), which side holds the single open slot (or null when explicitly closed). */
  compactPreferredSide: 'left' | 'right' | null;
  /** Whether the global AppRail is collapsed (56px) vs expanded (200px); defaults to true (collapsed). */
  appRailCollapsed?: boolean | undefined;
}

export interface VyWorkspaceLayoutState {
  mode: 'mobile' | 'compact-desktop' | 'wide-desktop';
  showDesktopLeft: boolean;
  showDesktopRight: boolean;
}

/**
 * Pure responsive layout resolver for the 3-column Vy Workspace v2 shell (#13277):
 * - >= 1280px AND available width after AppRail >= 1116px (wide-desktop): Left Sidebar + Center Stream + Right Rail
 *   can all stay open together while preserving >= 520px for the center conversation stream.
 * - >= 1024px otherwise (compact-desktop): auto-collapses Left Sidebar when Right Rail is open (or vice versa)
 *   so the center conversation stream stays >= 520px wide; closing the open side keeps both closed.
 * - < 1024px (mobile): single-column chat with slide-over Sheets for Left Sidebar and Right Rail.
 */
export function resolveVyWorkspaceLayout(input: VyWorkspaceLayoutInput): VyWorkspaceLayoutState {
  const { viewportWidth, leftPrefOpen, rightPrefOpen, compactPreferredSide, appRailCollapsed = true } = input;
  if (viewportWidth < VY_DESKTOP_COMPACT_MIN_PX) {
    return {
      mode: 'mobile',
      showDesktopLeft: false,
      showDesktopRight: false,
    };
  }
  const availableWidth = viewportWidth - (appRailCollapsed ? APP_RAIL_COLLAPSED_WIDTH_PX : APP_RAIL_EXPANDED_WIDTH_PX);
  if (viewportWidth < VY_DESKTOP_WIDE_MIN_PX || availableWidth < VY_WIDE_AVAILABLE_MIN_PX) {
    if (compactPreferredSide === null) {
      return {
        mode: 'compact-desktop',
        showDesktopLeft: false,
        showDesktopRight: false,
      };
    }
    if (leftPrefOpen && rightPrefOpen) {
      return {
        mode: 'compact-desktop',
        showDesktopLeft: compactPreferredSide === 'left',
        showDesktopRight: compactPreferredSide === 'right',
      };
    }
    return {
      mode: 'compact-desktop',
      showDesktopLeft: leftPrefOpen,
      showDesktopRight: rightPrefOpen,
    };
  }
  return {
    mode: 'wide-desktop',
    showDesktopLeft: leftPrefOpen,
    showDesktopRight: rightPrefOpen,
  };
}

function readViewportWidth(): number {
  if (typeof window === 'undefined') return 1440;
  return typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 1440;
}

function useViewportWidth(): number {
  const [width, setWidth] = useState<number>(readViewportWidth);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const sync = () => setWidth(readViewportWidth());
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  return width;
}

function mapTaskStatus(status: string): TaskStatus {
  if (status === 'in_review') return 'readyForReview';
  if (status === 'waiting') return 'tracking';
  if (status === 'todo') return 'needsInput';
  if (status === 'in_progress') return 'inProgress';
  return 'all';
}

function safeShowAiConnections(): boolean {
  try {
    return aiConnectionsVisible(getConfig().mcpEnabled);
  } catch {
    return false;
  }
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

  // Collapsible 3-column state persisted in shell-cache.ts + responsive auto-collapse on 1024-1279px
  // (or when an expanded AppRail leaves < 520px for the center conversation stream).
  const viewportWidth = useViewportWidth();
  const [appRailCollapsed] = useAppRailCollapsed();
  const [leftPrefOpen, setLeftPrefOpen] = useVyLeftSidebarOpen();
  const [rightPrefOpen, setRightPrefOpen] = useVyRightPanelOpen();
  const [compactPreferredSide, setCompactPreferredSide] = useState<'left' | 'right' | null>('right');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);

  const readCachedThreads = (targetOrgId: string): readonly CoworkerThreadView[] => {
    if (!targetOrgId) return EMPTY_THREADS_SNAPSHOT.threads;
    const cached = activeQueryClient.getQueryData<{ threads?: readonly CoworkerThreadView[] }>([
      'coworker-chat',
      'threads',
      targetOrgId,
      'gm',
    ]);
    return cached?.threads ?? EMPTY_THREADS_SNAPSHOT.threads;
  };

  // Controlled Vy thread bridge between VyLeftSidebar and CoworkerChatPanel.
  // Hydrate initial activeThreadId & threads from the IndexedDB-backed query cache on Frame 1 (#13280).
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() => readCachedThreads(orgId)[0]?.id ?? null);
  const [draftNewThread, setDraftNewThread] = useState(false);
  const [newThreadNonce, setNewThreadNonce] = useState(0);
  const [threadsSnapshot, setThreadsSnapshot] = useState<CoworkerChatThreadsSnapshot>(() => {
    const cachedThreads = readCachedThreads(orgId);
    if (cachedThreads.length === 0) return EMPTY_THREADS_SNAPSHOT;
    return {
      threads: cachedThreads,
      isLoading: false,
      isError: false,
      error: null,
      canCreate: false,
    };
  });
  const pinnedThreadIds = useVyPinnedThreadIds(orgId);

  // Strict cross-org state isolation when slug changes.
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    const nextCachedThreads = readCachedThreads(orgId);
    setFilter('all');
    setSelectedTask(null);
    setBriefPinnedOpen(!briefCollapsed);
    setActiveThreadId(nextCachedThreads[0]?.id ?? null);
    setDraftNewThread(false);
    setNewThreadNonce(0);
    setThreadsSnapshot(
      nextCachedThreads.length > 0
        ? { threads: nextCachedThreads, isLoading: false, isError: false, error: null, canCreate: false }
        : EMPTY_THREADS_SNAPSHOT,
    );
    setMobileSidebarOpen(false);
    setMobileRailOpen(false);
  }

  const layoutState = resolveVyWorkspaceLayout({
    viewportWidth,
    leftPrefOpen,
    rightPrefOpen,
    compactPreferredSide,
    appRailCollapsed,
  });

  // Dismiss mobile slide-over Sheets when viewport grows into desktop so modal overlay/focus trap cannot lock desktop.
  useEffect(() => {
    if (layoutState.mode !== 'mobile') {
      setMobileSidebarOpen(false);
      setMobileRailOpen(false);
    }
  }, [layoutState.mode]);

  const handleToggleDesktopLeft = useCallback(() => {
    if (layoutState.mode === 'compact-desktop') {
      if (layoutState.showDesktopLeft) {
        setLeftPrefOpen(false);
        setCompactPreferredSide(null);
      } else {
        setLeftPrefOpen(true);
        setCompactPreferredSide('left');
      }
      return;
    }
    setLeftPrefOpen((prev) => !prev);
  }, [layoutState.mode, layoutState.showDesktopLeft, setLeftPrefOpen]);

  const handleToggleDesktopRight = useCallback(() => {
    if (layoutState.mode === 'compact-desktop') {
      if (layoutState.showDesktopRight) {
        setRightPrefOpen(false);
        setCompactPreferredSide(null);
      } else {
        setRightPrefOpen(true);
        setCompactPreferredSide('right');
      }
      return;
    }
    setRightPrefOpen((prev) => !prev);
  }, [layoutState.mode, layoutState.showDesktopRight, setRightPrefOpen]);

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

  const handleSelectThread = useCallback(
    (threadId: string | null) => {
      setDraftNewThread(false);
      setActiveThreadId(threadId);
    },
    [],
  );

  const handleSidebarSelectThread = useCallback(
    (threadId: string) => {
      handleChatActivity();
      setDraftNewThread(false);
      setActiveThreadId(threadId);
    },
    [handleChatActivity],
  );

  const handleNewThread = useCallback(() => {
    handleChatActivity();
    setDraftNewThread(true);
    setActiveThreadId(null);
    setNewThreadNonce((prev) => prev + 1);
  }, [handleChatActivity]);

  const handleThreadsChange = useCallback((next: CoworkerChatThreadsSnapshot) => {
    setThreadsSnapshot((prev) =>
      prev.threads === next.threads &&
      prev.isLoading === next.isLoading &&
      prev.isError === next.isError &&
      prev.error === next.error &&
      prev.canCreate === next.canCreate
        ? prev
        : next,
    );
  }, []);

  const handleTogglePinThread = useCallback(
    (threadId: string) => {
      if (!orgId) return;
      toggleVyPinnedThreadId(orgId, threadId);
    },
    [orgId],
  );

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

  // Shares the live query key already warmed by OrgLayout so pending proposal badge stays in sync with zero extra load.
  const pendingInboxQuery = useQuery({
    ...orpc.inbox.list.queryOptions({ input: { status: 'pending' } }),
    staleTime: 30_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: every,
    retry: false,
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
    const rawModules = installedModules();
    modules = Array.isArray(rawModules) ? rawModules : [];
  } catch {
    modules = [];
  }
  const hrInstalled = modules.includes('hr');
  const financeOn = modules.includes('finance');
  const showAiConnections = safeShowAiConnections();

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
  const pendingApprovalsCount = useMemo(() => {
    if (Array.isArray(pendingInboxQuery.data)) return pendingInboxQuery.data.length;
    return todayItems
      .filter((item) => item.kind === 'proposal')
      .reduce((sum, item) => sum + (item.count ?? 1), 0);
  }, [pendingInboxQuery.data, todayItems]);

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
      setMobileRailOpen(false);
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
    setMobileRailOpen(false);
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
  const railPending =
    (!orgId && me.isPending) || (Boolean(orgId) && (todayQuery.isPending || tasksQuery.isPending));

  return (
    <div
      data-testid="vy-workspace-page"
      data-layout-mode={layoutState.mode}
      className="flex h-[calc(100dvh-3.75rem)] min-h-0 flex-col overflow-hidden overflow-x-hidden bg-background md:h-[calc(100dvh-3rem)] lg:flex-row"
    >
      <ScreenTitle name={t('title', { name: gmName })} />

      {/* Column 1: Collapsible Left Vy Sidebar (desktop aside + mobile left slide-over Sheet) */}
      <VyLeftSidebar
        slug={slug}
        gmName={coworkers.gm}
        threads={threadsSnapshot.threads}
        activeThreadId={activeThreadId}
        draftNewThread={draftNewThread}
        threadsLoading={(!orgId && me.isPending) || threadsSnapshot.isLoading}
        threadsError={threadsSnapshot.isError ? threadsSnapshot.error : null}
        canStartNewThread={canUseVy && threadsSnapshot.canCreate}
        pendingApprovalsCount={pendingApprovalsCount}
        showAiConnections={showAiConnections}
        pinnedThreadIds={pinnedThreadIds}
        onTogglePinThread={handleTogglePinThread}
        onSelectThread={handleSidebarSelectThread}
        onNewThread={handleNewThread}
        collapsed={!layoutState.showDesktopLeft}
        onToggleCollapsed={handleToggleDesktopLeft}
        mobileOpen={mobileSidebarOpen}
        onMobileOpenChange={setMobileSidebarOpen}
      />

      {/* Column 2: Pure Full-Height Center Conversation Stream */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Compact mobile (< lg) workspace bar with >= 44px touch targets for Left Sidebar & Right Rail Sheets */}
        <div
          data-testid="vy-mobile-bar"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background px-3 py-1 lg:hidden"
        >
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(true)}
            data-testid="vy-mobile-sidebar-trigger"
            className={cn(
              'inline-flex items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="menu" className="size-4 text-muted-foreground" />
            <span>{t('sidebar.mobileTrigger')}</span>
          </button>

          <button
            type="button"
            onClick={() => setMobileRailOpen(true)}
            data-testid="vy-mobile-rail-trigger"
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="tasks" className="size-4 text-muted-foreground" />
            <span>{t('layout.mobileTasksTrigger')}</span>
            {railItems.length > 0 ? (
              <span
                aria-hidden="true"
                className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-primary/10 px-1.5 font-mono text-xs font-medium text-primary tabular-nums"
              >
                {railItems.length}
              </span>
            ) : null}
          </button>
        </div>

        {/* Ultra-slim toggleable Today strip at top of center column */}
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
          variant="strip"
          leadingSlot={
            layoutState.mode !== 'mobile' && !layoutState.showDesktopLeft ? (
              <button
                type="button"
                onClick={handleToggleDesktopLeft}
                aria-label={t('sidebar.expand')}
                data-testid="vy-left-sidebar-expand"
                className="hidden size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none lg:inline-flex"
              >
                <NavIcon name="sidebarExpand" className="size-4" />
              </button>
            ) : null
          }
          trailingSlot={
            layoutState.mode !== 'mobile' && !layoutState.showDesktopRight ? (
              <button
                type="button"
                onClick={handleToggleDesktopRight}
                aria-label={t('layout.openTasksRail')}
                data-testid="vy-right-panel-expand"
                className="hidden items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none lg:inline-flex"
              >
                <NavIcon name="tasks" className="size-3.5" />
                {railItems.length > 0 ? (
                  <span aria-hidden="true" className="font-mono text-xs tabular-nums">
                    {railItems.length}
                  </span>
                ) : null}
              </button>
            ) : null
          }
        />

        {/* Pure full-height conversation stream + slim pill composer */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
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
              hideThreadBar={true}
              activeThreadId={activeThreadId}
              draftNewThread={draftNewThread}
              newThreadNonce={newThreadNonce}
              onSelectThread={handleSelectThread}
              onNewThread={handleNewThread}
              onThreadsChange={handleThreadsChange}
              onChatActivity={handleChatActivity}
            />
          ) : me.isPending ? (
            <div
              aria-busy="true"
              data-testid="vy-workspace-chat-skeleton"
              className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col justify-between px-4 py-4 md:px-6"
            >
              <span className="sr-only">{tc('loading')}</span>
              <div className="space-y-3">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-4 w-72 max-w-full" />
              </div>
              <Skeleton className="h-12 w-full rounded-3xl" />
            </div>
          ) : null}
        </div>
      </div>

      {/* Column 3: Right-hand Tasks Rail (inline on desktop when open; slide-over Sheet on mobile < lg) */}
      {layoutState.showDesktopRight ? (
        <VyTasksRail
          key={orgId || slug}
          filter={filter}
          onFilterChange={setFilter}
          items={railItems}
          isPending={railPending}
          onSelectItem={openRailItem}
          onClose={handleToggleDesktopRight}
          closeLabel={t('layout.collapseTasksRail')}
          className="hidden lg:flex lg:h-full lg:max-h-none lg:w-[21.25rem] lg:border-t-0 lg:border-l xl:w-[22rem]"
        />
      ) : null}

      <Sheet open={mobileRailOpen} onOpenChange={setMobileRailOpen}>
        <SheetContent
          side="right"
          showCloseButton={false}
          closeLabel={tc('close')}
          data-testid="vy-tasks-rail-sheet"
          className="w-[90vw] max-w-sm p-0 lg:hidden"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t('tasksRail.title')}</SheetTitle>
            <SheetDescription>{t('layout.mobileTasksDescription')}</SheetDescription>
          </SheetHeader>
          <VyTasksRail
            key={`mobile-${orgId || slug}`}
            filter={filter}
            onFilterChange={setFilter}
            items={railItems}
            isPending={railPending}
            onSelectItem={openRailItem}
            onClose={() => setMobileRailOpen(false)}
            closeLabel={tc('close')}
            className="flex h-full max-h-none w-full border-0 bg-transparent lg:w-full"
          />
        </SheetContent>
      </Sheet>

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
