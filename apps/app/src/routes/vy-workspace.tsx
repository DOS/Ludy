// SPDX-License-Identifier: AGPL-3.0-only
// Full-page Vy Workspace v2 (/$slug/vy, #13277, #13279, docs/plan/vy-workspace-v2.md):
// 3-column AI Coworker Command Center shell with collapsible Left Vy Sidebar (DB-backed pinned & recent threads),
// pure full-height center conversation stream + slim Today strip + slim pill composer, and Right Activity/Tasks Rail
// (Mode A) swapping cleanly into the non-blocking Lifecycle Progress Drawer (Mode B) with embedded proposal approval
// and inline Reply-to-task. Core rail, drawer, proposal approval, and task notes work 100% deterministically with AI off.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslations } from 'use-intl';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  COWORKER_ROSTER,
  type TodayCoworkers,
  type TodayItem,
  type VyActivityDetailResult,
  type VyActivityFilter,
  type VyChannelView,
  type VyOutputFilter,
  type VyOutputItem,
} from '@ludy/kernel-contract';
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
import { errorMessage, orpc } from '../lib/api.ts';
import { useAppRailCollapsed, useAppRailWidth } from '../lib/app-rail-prefs.ts';
import { getConfig } from '../lib/auth.ts';
import {
  createIdempotencyKey,
  createThread,
  listThreads,
  updateThread,
  type CoworkerThreadView,
} from '../lib/coworker-chat.ts';
import { readLastActiveVyThreadId, writeLastActiveVyThreadId } from '../lib/coworker-chat-cache.ts';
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
import { toast } from '../lib/toast.ts';
import { todayPath } from '../lib/today.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { getVyDockSuggestions } from '../lib/vy-floating-dock.ts';
import { hrWatchesToTasks, safeHrHref } from '../lib/vy-hr-watches.ts';
import {
  buildVyRailItems,
  safeTodayHref,
  vyActivityItemsToVyRailItems,
  type VyRailFilter,
  type VyRailItem,
} from '../lib/vy-today.ts';
import type { VyEntityRef } from '../lib/vy-tool-trace.ts';
import { VyLeftSidebar } from '../components/vy/vy-left-sidebar.tsx';
import { VyActivityDrawer, type VySelectedActivity } from '../components/vy/vy-activity-drawer.tsx';
import {
  VyChannelArchiveDialog,
  VyChannelFormDialog,
  type VyChannelFormValues,
  type VyChannelProjectOption,
} from '../components/vy/vy-channel-dialog.tsx';
import type { VyKnownEntity } from '../components/vy/vy-entity-chip.tsx';
import { VyOutputsTab } from '../components/vy/vy-outputs-tab.tsx';
import { VyRoutinesPanel } from '../components/vy/vy-routines-panel.tsx';
import { VyTasksRail, type TaskItem, type TaskStatus, type VyRightPanelTab } from '../components/vy/vy-tasks-rail.tsx';
import { VyTodayBriefCard } from '../components/vy/vy-today-brief-card.tsx';
import { ScreenTitle } from '../components/ui.tsx';
import {
  CoworkerChatPanel,
  type CoworkerChatPanelHandle,
  type CoworkerChatStarterPrompt,
  type CoworkerChatThreadsSnapshot,
} from '../components/coworker-chat-drawer.tsx';

const EMPTY_TODAY_ITEMS: readonly TodayItem[] = [];
const EMPTY_CHANNELS: readonly VyChannelView[] = [];
const EMPTY_OUTPUTS: readonly VyOutputItem[] = [];
const EMPTY_OUTPUT_COUNTS = Object.freeze({ all: 0, attachment: 0, proposal_draft: 0 });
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
  /** Whether the global AppRail is collapsed (56px) vs expanded (default 200px, up to 224px); defaults to true (collapsed). */
  appRailCollapsed?: boolean | undefined;
  /** Expanded desktop AppRail width in px when `appRailCollapsed` is false; defaults to 200. */
  appRailExpandedWidth?: number | undefined;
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
  const {
    viewportWidth,
    leftPrefOpen,
    rightPrefOpen,
    compactPreferredSide,
    appRailCollapsed = true,
    appRailExpandedWidth = APP_RAIL_EXPANDED_WIDTH_PX,
  } = input;
  if (viewportWidth < VY_DESKTOP_COMPACT_MIN_PX) {
    return {
      mode: 'mobile',
      showDesktopLeft: false,
      showDesktopRight: false,
    };
  }
  const availableWidth = viewportWidth - (appRailCollapsed ? APP_RAIL_COLLAPSED_WIDTH_PX : appRailExpandedWidth);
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

  const { orgDetail, role: orgDetailRole, canUseVy } = useOrgPermissions(Boolean(orgId));
  const permissionsLoaded = orgDetail.isSuccess;

  const aiMeter = useQuery({
    ...orpc.ai.meter.queryOptions({ input: {} }),
    enabled: Boolean(orgId),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
    refetchInterval: every,
  });

  const chatPanelRef = useRef<CoworkerChatPanelHandle>(null);
  const chatComposerRef = useRef<HTMLTextAreaElement>(null);
  // The control outside the rail that opened the drawer (a chip, a brief row): focus returns there on close.
  const drawerOpenerRef = useRef<HTMLElement | null>(null);
  const activeOrgIdRef = useRef(orgId);
  activeOrgIdRef.current = orgId;
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const [filter, setFilter] = useState<VyRailFilter>('all');
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [rightPanelTab, setRightPanelTab] = useState<VyRightPanelTab>('activity');
  const [outputsKindFilter, setOutputsKindFilter] = useState<VyOutputFilter>('all');
  const [channelDialog, setChannelDialog] = useState<
    { mode: 'create' } | { mode: 'edit'; channel: VyChannelView } | null
  >(null);
  const [archivingChannel, setArchivingChannel] = useState<VyChannelView | null>(null);
  const [selectedActivity, setSelectedActivity] = useState<VySelectedActivity | null>(null);
  const [centerView, setCenterView] = useState<'chat' | 'routines'>('chat');
  const [highlightedRoutineId, setHighlightedRoutineId] = useState<string | null>(null);
  const [briefCollapsed, setBriefCollapsed] = useVyBriefCollapsed();
  // Respect an already-persisted expanded preference across reloads/remounts (default is collapsed=true).
  const [briefPinnedOpen, setBriefPinnedOpen] = useState(() => !briefCollapsed);

  // Collapsible 3-column state persisted in shell-cache.ts + responsive auto-collapse on 1024-1279px
  // (or when an expanded AppRail leaves < 520px for the center conversation stream).
  const viewportWidth = useViewportWidth();
  const [appRailCollapsed] = useAppRailCollapsed();
  const [appRailExpandedWidth] = useAppRailWidth();
  const [leftPrefOpen, setLeftPrefOpen] = useVyLeftSidebarOpen();
  const [rightPrefOpen, setRightPrefOpen] = useVyRightPanelOpen();
  const [compactPreferredSide, setCompactPreferredSide] = useState<'left' | 'right' | null>('right');
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);

  const readCachedThreadsOrUndefined = (targetOrgId: string): readonly CoworkerThreadView[] | undefined => {
    if (!targetOrgId) return undefined;
    const cached = activeQueryClient.getQueryData<{ threads?: readonly CoworkerThreadView[] }>([
      'coworker-chat',
      'threads',
      targetOrgId,
      'gm',
    ]);
    return Array.isArray(cached?.threads) ? cached.threads : undefined;
  };

  const canSeedCachedVyThreads = !permissionsLoaded || canUseVy;

  const readInitialActiveThreadId = (targetOrgId: string): string | null => {
    if (!targetOrgId || !canSeedCachedVyThreads) return null;
    const cachedThreads = readCachedThreadsOrUndefined(targetOrgId);
    const remembered = readLastActiveVyThreadId(targetOrgId);
    if (remembered) {
      if (
        cachedThreads === undefined ||
        cachedThreads.length >= 20 ||
        cachedThreads.some((th) => th.id === remembered)
      ) {
        return remembered;
      }
    }
    return cachedThreads?.[0]?.id ?? null;
  };

  // Controlled Vy thread bridge between VyLeftSidebar and CoworkerChatPanel.
  // Hydrate initial activeThreadId & threads from the scoped cache on Frame 1 (#13280, #13507).
  const [activeThreadId, setActiveThreadId] = useState<string | null>(() => readInitialActiveThreadId(orgId));
  const [draftNewThread, setDraftNewThread] = useState(false);
  const [newThreadNonce, setNewThreadNonce] = useState(0);
  const [threadsSnapshot, setThreadsSnapshot] = useState<CoworkerChatThreadsSnapshot>(() => {
    const cachedThreads = canSeedCachedVyThreads ? (readCachedThreadsOrUndefined(orgId) ?? EMPTY_THREADS_SNAPSHOT.threads) : EMPTY_THREADS_SNAPSHOT.threads;
    if (cachedThreads.length === 0) return EMPTY_THREADS_SNAPSHOT;
    return {
      threads: cachedThreads,
      isLoading: false,
      isError: false,
      error: null,
      canCreate: false,
    };
  });
  const localPinnedThreadIds = useVyPinnedThreadIds(orgId);
  const hasServerPinMetadata = useMemo(
    () => threadsSnapshot.threads.some((th) => th.pinnedAt !== undefined),
    [threadsSnapshot.threads],
  );
  const pinnedThreadIds = useMemo(() => {
    if (!hasServerPinMetadata) return localPinnedThreadIds;
    return [...threadsSnapshot.threads]
      .filter((th) => Boolean(th.pinnedAt))
      .sort((a, b) => Date.parse(b.pinnedAt ?? '') - Date.parse(a.pinnedAt ?? ''))
      .map((th) => th.id);
  }, [hasServerPinMetadata, threadsSnapshot.threads, localPinnedThreadIds]);

  // Strict cross-org state isolation when slug changes.
  const [prevSlug, setPrevSlug] = useState(slug);
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    const nextCachedThreads = canSeedCachedVyThreads ? (readCachedThreadsOrUndefined(orgId) ?? EMPTY_THREADS_SNAPSHOT.threads) : EMPTY_THREADS_SNAPSHOT.threads;
    setFilter('all');
    setSelectedChannelId(null);
    setRightPanelTab('activity');
    setOutputsKindFilter('all');
    setChannelDialog(null);
    setArchivingChannel(null);
    setSelectedActivity(null);
    setCenterView('chat');
    setHighlightedRoutineId(null);
    setBriefPinnedOpen(!briefCollapsed);
    setActiveThreadId(readInitialActiveThreadId(orgId));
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

  // Hydrate remembered activeThreadId & cached threads on cold mount as soon as me.get resolves orgId,
  // and reset tenant-specific sidebar thread state unconditionally whenever orgId changes (#13507).
  const [prevHydratedOrgId, setPrevHydratedOrgId] = useState(orgId);
  if (orgId !== prevHydratedOrgId) {
    setPrevHydratedOrgId(orgId);
    setSelectedChannelId(null);
    setRightPanelTab('activity');
    setOutputsKindFilter('all');
    setChannelDialog(null);
    setArchivingChannel(null);
    setSelectedActivity(null);
    if (!orgId) {
      setActiveThreadId(null);
      setDraftNewThread(false);
      setThreadsSnapshot(EMPTY_THREADS_SNAPSHOT);
    } else {
      const nextCachedThreads = canSeedCachedVyThreads
        ? (readCachedThreadsOrUndefined(orgId) ?? EMPTY_THREADS_SNAPSHOT.threads)
        : EMPTY_THREADS_SNAPSHOT.threads;
      setDraftNewThread(false);
      setActiveThreadId(canSeedCachedVyThreads ? readInitialActiveThreadId(orgId) : null);
      setThreadsSnapshot(
        nextCachedThreads.length > 0
          ? { threads: nextCachedThreads, isLoading: false, isError: false, error: null, canCreate: false }
          : EMPTY_THREADS_SNAPSHOT,
      );
    }
  }

  const layoutState = resolveVyWorkspaceLayout({
    viewportWidth,
    leftPrefOpen,
    rightPrefOpen,
    compactPreferredSide,
    appRailCollapsed,
    appRailExpandedWidth,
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
      if (orgId && !selectedChannelId) writeLastActiveVyThreadId(orgId, threadId);
      setDraftNewThread(false);
      setActiveThreadId(threadId);
    },
    [orgId, selectedChannelId],
  );

  const handleSidebarSelectThread = useCallback(
    (threadId: string) => {
      handleChatActivity();
      setCenterView('chat');
      setHighlightedRoutineId(null);
      if (orgId && !selectedChannelId) writeLastActiveVyThreadId(orgId, threadId);
      setDraftNewThread(false);
      setActiveThreadId(threadId);
    },
    [handleChatActivity, orgId, selectedChannelId],
  );

  const handleSelectChannel = useCallback(
    (nextChannelId: string | null) => {
      if (nextChannelId === selectedChannelId) return;
      setSelectedChannelId(nextChannelId);
      setDraftNewThread(false);
      if (nextChannelId !== null) {
        const currentThread = threadsSnapshot.threads.find((th) => th.id === activeThreadId);
        if (!currentThread || currentThread.channelId !== nextChannelId) {
          setActiveThreadId(null);
        }
      }
    },
    [selectedChannelId, threadsSnapshot.threads, activeThreadId],
  );

  const handleThreadCreated = useCallback(
    (created: CoworkerThreadView) => {
      if (created.channelId) {
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
      }
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
    },
    [activeQueryClient],
  );

  const handleAttachmentsMutated = useCallback(() => {
    void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
  }, [activeQueryClient]);

  const handleNewThread = useCallback(() => {
    handleChatActivity();
    setCenterView('chat');
    setHighlightedRoutineId(null);
    setDraftNewThread(true);
    setActiveThreadId(null);
    setNewThreadNonce((prev) => prev + 1);
  }, [handleChatActivity]);

  const handleOpenRoutines = useCallback((routineId?: string) => {
    setCenterView('routines');
    setHighlightedRoutineId(routineId ?? null);
  }, []);

  const handleBackToChat = useCallback(() => {
    setCenterView('chat');
    setHighlightedRoutineId(null);
  }, []);

  const openActivityPanel = useCallback(
    (subjectType: 'routine_run' | VyEntityRef['type'], subjectId: string) => {
      const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
      drawerOpenerRef.current = active !== null && active !== document.body ? active : null;
      setSelectedActivity({ subjectType, subjectId, railItemId: `${subjectType}:${subjectId}` });
      if (layoutState.mode === 'mobile') {
        setMobileRailOpen(true);
      } else if (!layoutState.showDesktopRight) {
        setRightPrefOpen(true);
        setCompactPreferredSide('right');
      }
    },
    [layoutState.mode, layoutState.showDesktopRight, setRightPrefOpen],
  );

  const handleInspectRoutineRun = useCallback(
    (runId: string, requestOrgId?: string) => {
      if (requestOrgId && activeOrgIdRef.current !== requestOrgId) return;
      openActivityPanel('routine_run', runId);
    },
    [openActivityPanel],
  );

  const handleOpenEntity = useCallback(
    (entity: VyEntityRef) => openActivityPanel(entity.type, entity.id),
    [openActivityPanel],
  );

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
      const requestOrgId = orgId;
      const requestSlug = slug;
      const wasPinned = pinnedThreadIds.includes(threadId);
      const nextPinned = !wasPinned;
      const optimisticPinnedAt = nextPinned ? new Date().toISOString() : null;
      const existingThread = threadsSnapshot.threads.find((th) => th.id === threadId);
      const previousPinnedAt = existingThread?.pinnedAt ?? null;
      const threadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm'] as const;
      const threadChannelId = selectedChannelId ?? existingThread?.channelId ?? null;
      const scopedThreadsKey = threadChannelId
        ? (['coworker-chat', 'threads', requestOrgId, 'gm', threadChannelId] as const)
        : null;
      const previousCached = activeQueryClient.getQueryData<{ threads: CoworkerThreadView[] }>(threadsKey);
      const previousScopedCached = scopedThreadsKey
        ? activeQueryClient.getQueryData<{ threads: CoworkerThreadView[] }>(scopedThreadsKey)
        : undefined;

      toggleVyPinnedThreadId(requestOrgId, threadId);
      if (hasServerPinMetadata) {
        setThreadsSnapshot((prev) => ({
          ...prev,
          threads: prev.threads.map((th) => (th.id === threadId ? { ...th, pinnedAt: optimisticPinnedAt } : th)),
        }));
        if (previousCached) {
          activeQueryClient.setQueryData(threadsKey, {
            ...previousCached,
            threads: previousCached.threads.map((th) =>
              th.id === threadId ? { ...th, pinnedAt: optimisticPinnedAt } : th,
            ),
          });
        }
        if (scopedThreadsKey && previousScopedCached) {
          activeQueryClient.setQueryData(scopedThreadsKey, {
            ...previousScopedCached,
            threads: previousScopedCached.threads.map((th) =>
              th.id === threadId ? { ...th, pinnedAt: optimisticPinnedAt } : th,
            ),
          });
        }
      }

      void updateThread({
        orgId: requestOrgId,
        orgSlug: requestSlug,
        coworkerKey: 'gm',
        threadId,
        pinned: nextPinned,
      })
        .then(({ thread: updated }) => {
          activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) =>
            cur
              ? {
                  ...cur,
                  threads: cur.threads.map((th) =>
                    th.id === threadId ? { ...th, pinnedAt: updated.pinnedAt ?? null } : th,
                  ),
                }
              : cur,
          );
          if (scopedThreadsKey) {
            activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(scopedThreadsKey, (cur) =>
              cur
                ? {
                    ...cur,
                    threads: cur.threads.map((th) =>
                      th.id === threadId ? { ...th, pinnedAt: updated.pinnedAt ?? null } : th,
                    ),
                  }
                : cur,
            );
          }
          if (activeOrgIdRef.current === requestOrgId && activeSlugRef.current === requestSlug) {
            setThreadsSnapshot((prev) => ({
              ...prev,
              threads: prev.threads.map((th) =>
                th.id === threadId ? { ...th, pinnedAt: updated.pinnedAt ?? null } : th,
              ),
            }));
          }
        })
        .catch(() => {
          // Revert optimistic state on server failure (unless this is a legacy mock without PATCH support).
          if (hasServerPinMetadata) {
            toggleVyPinnedThreadId(requestOrgId, threadId);
            if (previousCached) {
              activeQueryClient.setQueryData(threadsKey, previousCached);
            }
            if (scopedThreadsKey && previousScopedCached) {
              activeQueryClient.setQueryData(scopedThreadsKey, previousScopedCached);
            }
            if (activeOrgIdRef.current === requestOrgId && activeSlugRef.current === requestSlug) {
              setThreadsSnapshot((prev) => ({
                ...prev,
                threads: prev.threads.map((th) =>
                  th.id === threadId ? { ...th, pinnedAt: previousPinnedAt } : th,
                ),
              }));
            }
          }
        });
    },
    [orgId, slug, selectedChannelId, threadsSnapshot.threads, pinnedThreadIds, activeQueryClient, hasServerPinMetadata],
  );

  const serverActivityFilter: VyActivityFilter =
    filter === 'active' || filter === 'suggested' || filter === 'completed' ? filter : 'all';

  const channelsQuery = useQuery({
    ...orpc.vy.channels.list.queryOptions({ input: { includeArchived: false, limit: 100 } }),
    staleTime: 30_000,
    placeholderData: keepPreviousOrgData,
    retry: false,
    enabled: Boolean(orgId),
  });
  const channels = useMemo(
    () => (Array.isArray(channelsQuery.data?.channels) ? channelsQuery.data.channels : EMPTY_CHANNELS),
    [channelsQuery.data],
  );
  const activeChannel = useMemo(
    () => (selectedChannelId ? channels.find((ch) => ch.id === selectedChannelId) ?? null : null),
    [selectedChannelId, channels],
  );

  // Auto-clear selectedChannelId if the active channel was archived/removed in another session.
  useEffect(() => {
    if (
      selectedChannelId !== null &&
      channelsQuery.isSuccess &&
      channelsQuery.data &&
      !channelsQuery.data.hasMore &&
      !channels.some((ch) => ch.id === selectedChannelId)
    ) {
      setSelectedChannelId(null);
    }
  }, [selectedChannelId, channelsQuery.isSuccess, channelsQuery.data, channels]);

  const vyActivityQuery = useQuery({
    ...orpc.vy.activity.list.queryOptions({
      input: {
        filter: serverActivityFilter,
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        limit: 60,
      },
    }),
    staleTime: 30_000,
    ...(selectedChannelId === null ? { placeholderData: keepPreviousOrgData } : {}),
    refetchInterval: every,
    retry: false,
    enabled: Boolean(orgId),
  });

  const vyOutputsQuery = useQuery({
    ...orpc.vy.outputs.list.queryOptions({
      input: {
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        kind: outputsKindFilter,
        limit: 50,
      },
    }),
    staleTime: 30_000,
    ...(selectedChannelId === null ? { placeholderData: keepPreviousOrgData } : {}),
    refetchInterval: every,
    retry: false,
    enabled: Boolean(orgId),
  });
  const outputItems = Array.isArray(vyOutputsQuery.data?.items) ? vyOutputsQuery.data.items : EMPTY_OUTPUTS;
  const outputCounts = vyOutputsQuery.data?.counts ?? EMPTY_OUTPUT_COUNTS;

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

  const vyRoutinesCountQuery = useQuery({
    ...orpc.vy.routines.list.queryOptions({ input: { includeArchived: false, limit: 50 } }),
    staleTime: 60_000,
    placeholderData: keepPreviousOrgData,
    retry: false,
    enabled: Boolean(orgId),
  });
  const activeRoutinesCount = useMemo(
    () => (Array.isArray(vyRoutinesCountQuery.data) ? vyRoutinesCountQuery.data.filter((r) => r.status === 'active').length : 0),
    [vyRoutinesCountQuery.data],
  );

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
  const projectsInstalled = modules.includes('projects');
  const showAiConnections = safeShowAiConnections();

  const needsProjectsList =
    projectsInstalled &&
    Boolean(orgId) &&
    (channelDialog !== null || channels.some((ch) => ch.scopeProjectId !== null));
  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active'] } }),
    staleTime: 60_000,
    retry: false,
    enabled: needsProjectsList,
  });
  const channelProjectOptions: readonly VyChannelProjectOption[] = useMemo(
    () =>
      Array.isArray(projectsQuery.data?.projects)
        ? projectsQuery.data.projects.map((project) => ({ id: project.id, name: project.name }))
        : [],
    [projectsQuery.data],
  );
  const projectNamesById = useMemo(() => {
    const map = new Map<string, string>();
    for (const project of channelProjectOptions) {
      map.set(project.id, project.name);
    }
    return map;
  }, [channelProjectOptions]);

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

  const resolveTodayTitleKey = useCallback(
    (key: string, params?: Record<string, string | number>, fallbackKind: TodayItem['kind'] = 'flag'): string => {
      const translate = tTodayItems as unknown as {
        raw: (k: string) => unknown;
        (k: string, values: Record<string, string | number>): string;
      };
      try {
        if (typeof translate.raw(key) === 'string') {
          const text = translate(key, params ?? {});
          if (!text.endsWith(key)) return text;
        }
      } catch {
        // Not a message of the catalog.
      }
      return tToday(`fallback.${fallbackKind}`);
    },
    [tToday, tTodayItems],
  );

  const resolveTodayTitle = useCallback(
    (item: TodayItem): string => resolveTodayTitleKey(item.title.key, item.title.params, item.kind),
    [resolveTodayTitleKey],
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

  const railItems = useMemo(() => {
    if (vyActivityQuery.data && Array.isArray(vyActivityQuery.data.items)) {
      return vyActivityItemsToVyRailItems({
        slug,
        items: vyActivityQuery.data.items,
        resolveTodayTitleKey: (key, params) => resolveTodayTitleKey(key, params),
        resolveHrWatchTitleKey: (id) => {
          const translate = tFeed as unknown as {
            raw: (k: string) => unknown;
            (k: string, values?: Record<string, string | number>): string;
          };
          const key = `items.${id}`;
          try {
            if (typeof translate.raw(key) === 'string') return translate(key, {});
          } catch {
            // Unknown HR watch catalog key: fall back to raw id.
          }
          return id;
        },
        formatMoney: (amount, currency) => f.money(amount, currency),
        formatDate: (iso) => f.date(iso),
        formatDateTime: (iso) => f.compactDateTime(iso),
        todayLabel: t('today'),
        dueLabel: (when) => tToday('due', { when }),
      });
    }
    // Do not fall back to unfiltered workspace items when a channel filter is active.
    if (selectedChannelId !== null) {
      return [];
    }
    return buildVyRailItems({
      slug,
      todayItems,
      coworkers,
      tasks: realTasks,
      hrWatches: hrTasks,
      resolveTodayTitle,
      formatMoney: (amount, currency) => f.money(amount, currency),
      formatDate: (iso) => f.date(iso),
      formatDateTime: (iso) => f.compactDateTime(iso),
      todayLabel: t('today'),
      dueLabel: (when) => tToday('due', { when }),
    });
  }, [
    vyActivityQuery.data,
    selectedChannelId,
    slug,
    todayItems,
    coworkers,
    realTasks,
    hrTasks,
    resolveTodayTitleKey,
    resolveTodayTitle,
    tFeed,
    f,
    t,
    tToday,
  ]);

  // Titles for the chips in the chat come from the unfiltered list, so a chip does not change with the rail's filter tab.
  // It is the rail's own query on the default tab, and has no refresh interval of its own on the others.
  const allActivityQuery = useQuery({
    ...orpc.vy.activity.list.queryOptions({ input: { filter: 'all', limit: 60 } }),
    staleTime: 30_000,
    retry: false,
    enabled: Boolean(orgId),
  });
  const knownEntities = useMemo(() => {
    const known = new Map<string, VyKnownEntity>();
    for (const task of realTasks) known.set(`task:${task.id}`, { title: task.title });
    const items = Array.isArray(allActivityQuery.data?.items) ? allActivityQuery.data.items : [];
    for (const item of items) {
      if (item.subjectType === 'task' || item.subjectType === 'proposal') {
        known.set(`${item.subjectType}:${item.subjectId}`, { title: item.title, lifecycleStatus: item.lifecycleStatus });
      }
    }
    return known;
  }, [allActivityQuery.data, realTasks]);
  const resolveEntity = useCallback(
    (entity: VyEntityRef) => knownEntities.get(`${entity.type}:${entity.id}`) ?? null,
    [knownEntities],
  );

  const handleCloseActivityDrawer = useCallback(() => {
    const restoreId = selectedActivity?.railItemId;
    const opener = drawerOpenerRef.current;
    drawerOpenerRef.current = null;
    setSelectedActivity(null);
    if (restoreId && typeof document !== 'undefined') {
      globalThis.setTimeout(() => {
        const escaped =
          typeof globalThis.CSS !== 'undefined' && typeof globalThis.CSS.escape === 'function'
            ? globalThis.CSS.escape(restoreId)
            : restoreId.replace(/["\\]/g, '\\$&');
        const origin =
          (opener?.isConnected ? opener : null) ??
          document.querySelector<HTMLElement>(`[data-vy-rail-item-id="${escaped}"]`) ??
          document.querySelector<HTMLElement>(`[data-vy-entity-ref="${escaped}"]`);
        origin?.focus();
      }, 0);
    }
  }, [selectedActivity?.railItemId]);

  // One click on an inspectable task/proposal/MCP action/routine run swaps the right panel into Mode B (VyActivityDrawer).
  // Today signals and HR watches navigate directly to their validated in-app screens.
  const openRailItem = useCallback(
    (item: VyRailItem) => {
      drawerOpenerRef.current = null;
      if (
        item.subjectId &&
        (item.subjectType === 'routine_run' ||
          (item.inspectable &&
            (item.subjectType === 'task' || item.subjectType === 'proposal' || item.subjectType === 'external_mcp_action')))
      ) {
        setSelectedActivity({
          subjectType: item.subjectType,
          subjectId: item.subjectId,
          railItemId: item.id,
        });
        return;
      }
      if (item.source === 'task' && item.task) {
        setSelectedActivity({
          subjectType: 'task',
          subjectId: item.task.id,
          railItemId: item.id,
        });
        return;
      }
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
      }
    },
    [slug, navigate],
  );

  const canCreateTask = Boolean(orgId) && roleHere !== 'viewer';
  const canManageChannels = Boolean(orgId) && canUseVy;
  const canDecideExternalMcp = roleHere === 'owner' || roleHere === 'admin';
  const orgBookCurrency = orgDetail.data?.baseCurrency ?? 'VND';
  const aiOn = aiMeter.data ? aiMeter.data.aiOn && aiMeter.data.state !== 'stop' : false;

  const handleSubmitChannelForm = useCallback(
    async (values: VyChannelFormValues) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      if (!requestOrgId) return;
      if (channelDialog?.mode === 'edit') {
        const prev = channelDialog.channel;
        const payload = {
          channelId: prev.id,
          ...(values.name !== prev.name ? { name: values.name } : {}),
          ...(values.scopeApp !== prev.scopeApp ? { scopeApp: values.scopeApp } : {}),
          ...(values.scopeProjectId !== prev.scopeProjectId ? { scopeProjectId: values.scopeProjectId } : {}),
        };
        if (
          payload.name === undefined &&
          payload.scopeApp === undefined &&
          payload.scopeProjectId === undefined
        ) {
          return;
        }
        await orpc.vy.channels.update.call(payload);
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
        toast(t('channels.toasts.updated'), 'success');
      } else {
        await orpc.vy.channels.create.call({
          name: values.name,
          scopeApp: values.scopeApp,
          scopeProjectId: values.scopeProjectId,
        });
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
        toast(t('channels.toasts.created'), 'success');
      }
    },
    [orgId, slug, channelDialog, activeQueryClient, t],
  );

  const handleConfirmArchiveChannel = useCallback(
    async (channelId: string) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      await orpc.vy.channels.archive.call({ channelId });
      if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
      if (selectedChannelId === channelId) {
        setSelectedChannelId(null);
      }
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
      void activeQueryClient.invalidateQueries({ queryKey: ['coworker-chat', 'threads', requestOrgId, 'gm'] });
      toast(t('channels.toasts.archived'), 'success');
    },
    [selectedChannelId, activeQueryClient, orgId, slug, t],
  );

  const handleAssignThreadChannel = useCallback(
    async (threadId: string, channelId: string | null) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      if (!requestOrgId) return;
      try {
        await orpc.vy.channels.assignThread.call({ threadId, channelId });
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
        void activeQueryClient.invalidateQueries({ queryKey: ['coworker-chat', 'threads', requestOrgId, 'gm'] });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
        toast(
          channelId ? t('channels.toasts.threadAssigned') : t('channels.toasts.threadUnassigned'),
          'success',
        );
      } catch (err) {
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
        toast(errorMessage(err), 'error');
      }
    },
    [orgId, slug, activeQueryClient, t],
  );

  const handleOpenOutputProposal = useCallback(
    (proposalId: string) => {
      openActivityPanel('proposal', proposalId);
    },
    [openActivityPanel],
  );

  const handleOpenOutputThread = useCallback(
    async (threadId: string) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      if (!requestOrgId) return;
      const threadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm'] as const;
      let target = threadsSnapshot.threads.find((th) => th.id === threadId) ?? null;

      if (!target) {
        try {
          const fetched = await listThreads({
            orgId: requestOrgId,
            orgSlug: requestSlug,
            coworkerKey: 'gm',
            includeArchived: true,
            limit: 50,
          });
          target = fetched.threads.find((th) => th.id === threadId) ?? null;
          if (target) {
            activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) => ({
              threads: [target!, ...(cur?.threads ?? []).filter((th) => th.id !== target!.id)],
            }));
            if (selectedChannelId && target.channelId === selectedChannelId) {
              const scopedKey = ['coworker-chat', 'threads', requestOrgId, 'gm', selectedChannelId] as const;
              activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(scopedKey, (cur) => ({
                threads: [target!, ...(cur?.threads ?? []).filter((th) => th.id !== target!.id)],
              }));
            }
          }
        } catch {
          // Fall through and select the requested thread ID even if archived lookup fails.
        }
      }

      if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) return;
      if (target) {
        setThreadsSnapshot((prev) => ({
          ...prev,
          threads: [target!, ...prev.threads.filter((th) => th.id !== target!.id)],
        }));
      }
      const needsClearChannel =
        selectedChannelId !== null && (!target || target.channelId !== selectedChannelId);
      if (needsClearChannel) {
        setSelectedChannelId(null);
      }
      handleChatActivity();
      setCenterView('chat');
      setHighlightedRoutineId(null);
      if (!selectedChannelId || needsClearChannel) {
        writeLastActiveVyThreadId(requestOrgId, threadId);
      }
      setDraftNewThread(false);
      setActiveThreadId(threadId);
      setMobileRailOpen(false);
    },
    [orgId, slug, threadsSnapshot.threads, activeQueryClient, selectedChannelId, handleChatActivity],
  );

  const handleQuickCreateTask = useCallback(
    async (title: string) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      const created = await orpc.tasks.create.call({
        title,
        assigneePositionId: null,
        idempotencyKey: createIdempotencyKey(),
      });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.tasks.list.key() });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.today.list.key() });
      toast(t('tasksRail.quickCreate.createdToast'), 'success');

      if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
        return;
      }

      const canSendChat = Boolean(chatPanelRef.current?.canSendNow());
      let linkedToSelectedChannel = false;
      if (canUseVy && threadsSnapshot.canCreate && (canSendChat || selectedChannelId !== null)) {
        try {
          const { thread } = await createThread({
            orgId: requestOrgId,
            orgSlug: requestSlug,
            coworkerKey: 'gm',
            title: title.slice(0, 80),
            taskId: created.taskId,
            ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
          });
          linkedToSelectedChannel = Boolean(selectedChannelId && thread.channelId === selectedChannelId);
          const threadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm'] as const;
          activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) => ({
            threads: [thread, ...(cur?.threads ?? []).filter((th) => th.id !== thread.id)],
          }));
          if (selectedChannelId) {
            const scopedThreadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm', selectedChannelId] as const;
            activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(scopedThreadsKey, (cur) => ({
              threads: [thread, ...(cur?.threads ?? []).filter((th) => th.id !== thread.id)],
            }));
            void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
            void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
          }
          if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
            return;
          }
          setThreadsSnapshot((prev) => ({
            ...prev,
            threads: [thread, ...prev.threads.filter((th) => th.id !== thread.id)],
          }));
          if (canSendChat) {
            handleChatActivity();
            if (!selectedChannelId) {
              writeLastActiveVyThreadId(requestOrgId, thread.id);
            }
            setDraftNewThread(false);
            setActiveThreadId(thread.id);
            await chatPanelRef.current?.sendToThread(thread.id, title);
          }
        } catch {
          // Task is already persisted deterministically; ignore best-effort chat dispatch failure.
        }
      }

      // If the user quick-created a task while filtered to a channel and AI/chat could not bind
      // a channel thread for it, clear the channel filter so the new task appears immediately.
      if (
        selectedChannelId !== null &&
        !linkedToSelectedChannel &&
        activeOrgIdRef.current === requestOrgId &&
        activeSlugRef.current === requestSlug
      ) {
        setSelectedChannelId(null);
      }
    },
    [activeQueryClient, t, canUseVy, threadsSnapshot.canCreate, orgId, slug, selectedChannelId, handleChatActivity],
  );

  const handleStartSuggestedItem = useCallback(
    async (item: VyRailItem) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      try {
        const created = await orpc.tasks.create.call({
          title: item.title.slice(0, 300),
          assigneePositionId: null,
          idempotencyKey: createIdempotencyKey(),
        });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.tasks.list.key() });
        void activeQueryClient.invalidateQueries({ queryKey: orpc.today.list.key() });
        toast(t('tasksRail.startedToast'), 'success');
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
          return;
        }
        setSelectedActivity({
          subjectType: 'task',
          subjectId: created.taskId,
          railItemId: `task:${created.taskId}`,
        });
      } catch (err) {
        toast(errorMessage(err), 'error');
      }
    },
    [activeQueryClient, orgId, slug, t],
  );

  const ensureBoundVyThread = useCallback(
    async (
      detail: VyActivityDetailResult,
      requestOrgId: string,
      requestSlug: string,
    ): Promise<{ threadId: string; isNew: boolean; channelId: string | null } | null> => {
      const threadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm'] as const;
      if (detail.linkedThreadId) {
        const snapshotMatch = threadsSnapshot.threads.find((th) => th.id === detail.linkedThreadId) ?? null;
        let resolvedChannelId: string | null = snapshotMatch?.channelId ?? null;
        if (!snapshotMatch) {
          try {
            const fetched = await listThreads({
              orgId: requestOrgId,
              orgSlug: requestSlug,
              coworkerKey: 'gm',
              ...(detail.taskId
                ? { taskId: detail.taskId }
                : detail.proposalId
                  ? { proposalId: detail.proposalId }
                  : {}),
              limit: 5,
            });
            const matched = fetched.threads.find((th) => th.id === detail.linkedThreadId) ?? fetched.threads[0];
            if (matched) {
              resolvedChannelId = matched.channelId ?? null;
              activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) => ({
                threads: [matched, ...(cur?.threads ?? []).filter((th) => th.id !== matched.id)],
              }));
              if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
                return null;
              }
              setThreadsSnapshot((prev) => ({
                ...prev,
                threads: [matched, ...prev.threads.filter((th) => th.id !== matched.id)],
              }));
            }
          } catch {
            // Fall through and select linkedThreadId even if sidebar cache refresh fails.
          }
        }
        if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
          return null;
        }
        return { threadId: detail.linkedThreadId, isNew: false, channelId: resolvedChannelId };
      }
      const existing = threadsSnapshot.threads.find(
        (th) =>
          (detail.taskId && th.taskId === detail.taskId) ||
          (!detail.taskId && detail.proposalId && th.proposalId === detail.proposalId),
      );
      if (existing) {
        activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) =>
          cur
            ? { threads: [existing, ...cur.threads.filter((th) => th.id !== existing.id)] }
            : cur,
        );
        return { threadId: existing.id, isNew: false, channelId: existing.channelId ?? null };
      }

      const { thread: created } = await createThread({
        orgId: requestOrgId,
        orgSlug: requestSlug,
        coworkerKey: 'gm',
        title: detail.title.slice(0, 80),
        ...(detail.taskId
          ? { taskId: detail.taskId }
          : detail.proposalId
            ? { proposalId: detail.proposalId }
            : {}),
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
      });
      activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(threadsKey, (cur) => ({
        threads: [created, ...(cur?.threads ?? []).filter((th) => th.id !== created.id)],
      }));
      if (selectedChannelId) {
        const scopedThreadsKey = ['coworker-chat', 'threads', requestOrgId, 'gm', selectedChannelId] as const;
        activeQueryClient.setQueryData<{ threads: CoworkerThreadView[] } | undefined>(scopedThreadsKey, (cur) => ({
          threads: [created, ...(cur?.threads ?? []).filter((th) => th.id !== created.id)],
        }));
        void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.channels.list.key() });
      }
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.detail.key() });
      void activeQueryClient.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
      if (activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
        return null;
      }
      setThreadsSnapshot((prev) => ({
        ...prev,
        threads: [created, ...prev.threads.filter((th) => th.id !== created.id)],
      }));
      return { threadId: created.id, isNew: true, channelId: created.channelId ?? selectedChannelId ?? null };
    },
    [threadsSnapshot.threads, activeQueryClient, selectedChannelId],
  );

  const handleOpenActivityChatThread = useCallback(
    async (detail: VyActivityDetailResult) => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      const ensured = await ensureBoundVyThread(detail, requestOrgId, requestSlug);
      if (!ensured || activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
        return;
      }
      const clearedChannel = selectedChannelId !== null && ensured.channelId !== selectedChannelId;
      if (clearedChannel) {
        setSelectedChannelId(null);
      }
      handleChatActivity();
      setCenterView('chat');
      setHighlightedRoutineId(null);
      if (!selectedChannelId || clearedChannel) {
        writeLastActiveVyThreadId(requestOrgId, ensured.threadId);
      }
      setDraftNewThread(false);
      setActiveThreadId(ensured.threadId);
      setMobileRailOpen(false);
      chatPanelRef.current?.revealLatest(ensured.threadId);
      // On a phone the focus would raise the keyboard over the thread the person came to read.
      if (layoutState.mode !== 'mobile') globalThis.setTimeout(() => chatComposerRef.current?.focus(), 0);
    },
    [ensureBoundVyThread, handleChatActivity, layoutState.mode, orgId, slug, selectedChannelId],
  );

  const handleReplyWithVy = useCallback(
    async (detail: VyActivityDetailResult, text: string): Promise<boolean> => {
      const requestOrgId = orgId;
      const requestSlug = slug;
      if (!chatPanelRef.current?.canSendNow()) return false;
      const ensured = await ensureBoundVyThread(detail, requestOrgId, requestSlug);
      if (!ensured || activeOrgIdRef.current !== requestOrgId || activeSlugRef.current !== requestSlug) {
        return false;
      }
      const needsClearChannel = selectedChannelId !== null && ensured.channelId !== selectedChannelId;
      // Clear the active channel filter synchronously before starting the stream so CoworkerChatPanel
      // switches to the unfiltered thread list containing the bound thread rather than aborting it.
      if (needsClearChannel) {
        flushSync(() => {
          setSelectedChannelId(null);
          setDraftNewThread(false);
          setActiveThreadId(ensured.threadId);
        });
      }
      const messageText = ensured.isNew ? `[${detail.title}]\n${text}` : text;
      const sent = (await chatPanelRef.current?.sendToThread(ensured.threadId, messageText)) ?? false;
      if (sent && activeOrgIdRef.current === requestOrgId && activeSlugRef.current === requestSlug) {
        handleChatActivity();
        setCenterView('chat');
        setHighlightedRoutineId(null);
        if (!selectedChannelId || needsClearChannel) {
          writeLastActiveVyThreadId(requestOrgId, ensured.threadId);
        }
        setDraftNewThread(false);
        setActiveThreadId(ensured.threadId);
      }
      return sent;
    },
    [ensureBoundVyThread, handleChatActivity, orgId, slug, selectedChannelId],
  );

  const railPending =
    (!orgId && me.isPending) ||
    (Boolean(orgId) &&
      vyActivityQuery.data === undefined &&
      (selectedChannelId !== null ? vyActivityQuery.isPending : todayQuery.isPending || tasksQuery.isPending));

  const railError =
    Boolean(orgId) && selectedChannelId !== null && vyActivityQuery.isError && vyActivityQuery.data === undefined;

  const outputsPending = (!orgId && me.isPending) || (Boolean(orgId) && vyOutputsQuery.isPending);

  const renderOutputsTab = () => (
    <VyOutputsTab
      slug={slug}
      activeChannelId={selectedChannelId}
      activeChannelName={activeChannel?.name ?? null}
      onClearChannel={() => handleSelectChannel(null)}
      aiOn={aiOn}
      items={outputItems}
      counts={outputCounts}
      kindFilter={outputsKindFilter}
      onKindFilterChange={setOutputsKindFilter}
      isPending={outputsPending}
      isError={vyOutputsQuery.isError && vyOutputsQuery.data === undefined}
      error={vyOutputsQuery.error}
      onRetry={() => void vyOutputsQuery.refetch()}
      coworkerNames={coworkers}
      onOpenProposal={handleOpenOutputProposal}
      onOpenThread={handleOpenOutputThread}
    />
  );

  return (
    <div
      data-testid="vy-workspace-page"
      data-layout-mode={layoutState.mode}
      className="flex h-[calc(100dvh-var(--shell-topbar-h))] min-h-0 flex-col overflow-hidden overflow-x-hidden bg-background lg:flex-row"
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
        routinesActive={centerView === 'routines'}
        activeRoutinesCount={activeRoutinesCount}
        onOpenRoutines={() => handleOpenRoutines()}
        showAiConnections={showAiConnections}
        pinnedThreadIds={pinnedThreadIds}
        onTogglePinThread={handleTogglePinThread}
        onSelectThread={handleSidebarSelectThread}
        onNewThread={handleNewThread}
        channels={channels}
        channelsLoading={(!orgId && me.isPending) || (Boolean(orgId) && channelsQuery.isPending)}
        channelsError={channelsQuery.isError ? channelsQuery.error : null}
        activeChannelId={selectedChannelId}
        canManageChannels={canManageChannels}
        projectNamesById={projectNamesById}
        onSelectChannel={handleSelectChannel}
        onCreateChannel={() => setChannelDialog({ mode: 'create' })}
        onRenameChannel={(channel) => setChannelDialog({ mode: 'edit', channel })}
        onArchiveChannel={(channel) => setArchivingChannel(channel)}
        onAssignThreadChannel={handleAssignThreadChannel}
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
          onOpenEntity={handleOpenEntity}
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

        {/* Center pane: keeps CoworkerChatPanel mounted (preserving #13507 instant cache) and swaps in VyRoutinesPanel without leaving /$slug/vy */}
        {centerView === 'routines' && orgId ? (
          <VyRoutinesPanel
            key={orgId}
            orgId={orgId}
            slug={slug}
            currentUserId={me.data?.userId ?? null}
            canUseVy={canUseVy}
            permissionsLoaded={permissionsLoaded}
            wholeOrgScope={orgDetail.data?.wholeOrgScope ?? true}
            canMutateRoutines={canUseVy && canCreateTask}
            canManageCoworkers={canDecideExternalMcp}
            coworkerNames={coworkers}
            highlightedRoutineId={highlightedRoutineId}
            onBackToChat={handleBackToChat}
            onInspectRoutineRun={handleInspectRoutineRun}
          />
        ) : null}

        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col overflow-hidden',
            centerView === 'routines' && orgId && 'hidden',
          )}
        >
          {orgId ? (
            <CoworkerChatPanel
              ref={chatPanelRef}
              composerRef={chatComposerRef}
              key={orgId}
              orgId={orgId}
              slug={slug}
              open={true}
              canUseVy={canUseVy}
              permissionsLoaded={permissionsLoaded}
              aiMeter={aiMeter.data}
              role={orgDetailRole ?? roleHere}
              embedded={true}
              layout="workspace"
              starterPrompts={starterPrompts}
              hideComposer={false}
              hideThreadBar={true}
              channelId={selectedChannelId}
              activeThreadId={activeThreadId}
              draftNewThread={draftNewThread}
              newThreadNonce={newThreadNonce}
              onSelectThread={handleSelectThread}
              onThreadCreated={handleThreadCreated}
              onAttachmentsMutated={handleAttachmentsMutated}
              onNewThread={handleNewThread}
              onThreadsChange={handleThreadsChange}
              onChatActivity={handleChatActivity}
              onOpenEntity={handleOpenEntity}
              resolveEntity={resolveEntity}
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

      {/* Column 3: Right-hand Activity/Tasks Rail (Mode A) swapping into Progress Timeline Drawer (Mode B) */}
      {layoutState.showDesktopRight ? (
        selectedActivity ? (
          <VyActivityDrawer
            key={`desktop-drawer-${orgId || slug}-${selectedActivity.subjectType}-${selectedActivity.subjectId}`}
            slug={slug}
            gmName={coworkers.gm}
            selected={selectedActivity}
            canUseVy={canUseVy}
            canOpenVyThread={canUseVy && threadsSnapshot.canCreate}
            canMutateTasks={canCreateTask}
            canDecideExternalMcp={canDecideExternalMcp}
            orgBookCurrency={orgBookCurrency}
            coworkerNames={coworkers}
            onBack={handleCloseActivityDrawer}
            onOpenChatThread={handleOpenActivityChatThread}
            onReplyWithVy={handleReplyWithVy}
            onOpenRoutines={handleOpenRoutines}
            onClose={handleToggleDesktopRight}
            closeLabel={t('layout.collapseTasksRail')}
            className="hidden lg:flex lg:h-full lg:max-h-none lg:w-[21.25rem] lg:border-t-0 lg:border-l xl:w-[22rem]"
          />
        ) : (
          <VyTasksRail
            key={orgId || slug}
            filter={filter}
            onFilterChange={setFilter}
            items={railItems}
            isPending={railPending}
            isError={railError}
            error={vyActivityQuery.error}
            onRetry={() => void vyActivityQuery.refetch()}
            gmName={coworkers.gm}
            canCreateTask={canCreateTask}
            onQuickCreateTask={handleQuickCreateTask}
            onStartSuggestedItem={handleStartSuggestedItem}
            onSelectItem={openRailItem}
            panelTab={rightPanelTab}
            onPanelTabChange={setRightPanelTab}
            outputsCount={outputCounts.all}
            outputsContent={renderOutputsTab()}
            activeChannelName={activeChannel?.name ?? null}
            onClearChannel={() => handleSelectChannel(null)}
            onClose={handleToggleDesktopRight}
            closeLabel={t('layout.collapseTasksRail')}
            className="hidden lg:flex lg:h-full lg:max-h-none lg:w-[21.25rem] lg:border-t-0 lg:border-l xl:w-[22rem]"
          />
        )
      ) : null}

      <Sheet
        open={mobileRailOpen}
        onOpenChange={(open) => {
          setMobileRailOpen(open);
          if (!open) setSelectedActivity(null);
        }}
      >
        <SheetContent
          side="right"
          showCloseButton={false}
          closeLabel={tc('close')}
          data-testid="vy-tasks-rail-sheet"
          className="w-[90vw] max-w-sm p-0 lg:hidden"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{selectedActivity ? t('drawer.landmarkLabel') : t('tasksRail.title')}</SheetTitle>
            <SheetDescription>{t('layout.mobileTasksDescription')}</SheetDescription>
          </SheetHeader>
          {selectedActivity ? (
            <VyActivityDrawer
              key={`mobile-drawer-${orgId || slug}-${selectedActivity.subjectType}-${selectedActivity.subjectId}`}
              slug={slug}
              gmName={coworkers.gm}
              selected={selectedActivity}
              canUseVy={canUseVy}
              canOpenVyThread={canUseVy && threadsSnapshot.canCreate}
              canMutateTasks={canCreateTask}
              canDecideExternalMcp={canDecideExternalMcp}
              orgBookCurrency={orgBookCurrency}
              coworkerNames={coworkers}
              onBack={handleCloseActivityDrawer}
              onOpenChatThread={handleOpenActivityChatThread}
              onReplyWithVy={handleReplyWithVy}
              onOpenRoutines={(routineId) => {
                setMobileRailOpen(false);
                handleOpenRoutines(routineId);
              }}
              onClose={() => {
                setSelectedActivity(null);
                setMobileRailOpen(false);
              }}
              closeLabel={tc('close')}
              className="flex h-full max-h-none w-full border-0 bg-transparent lg:w-full"
            />
          ) : (
            <VyTasksRail
              key={`mobile-${orgId || slug}`}
              filter={filter}
              onFilterChange={setFilter}
              items={railItems}
              isPending={railPending}
              isError={railError}
              error={vyActivityQuery.error}
              onRetry={() => void vyActivityQuery.refetch()}
              gmName={coworkers.gm}
              canCreateTask={canCreateTask}
              onQuickCreateTask={handleQuickCreateTask}
              onStartSuggestedItem={handleStartSuggestedItem}
              onSelectItem={openRailItem}
              panelTab={rightPanelTab}
              onPanelTabChange={setRightPanelTab}
              outputsCount={outputCounts.all}
              outputsContent={renderOutputsTab()}
              activeChannelName={activeChannel?.name ?? null}
              onClearChannel={() => handleSelectChannel(null)}
              onClose={() => setMobileRailOpen(false)}
              closeLabel={tc('close')}
              className="flex h-full max-h-none w-full border-0 bg-transparent lg:w-full"
            />
          )}
        </SheetContent>
      </Sheet>

      <VyChannelFormDialog
        open={channelDialog !== null}
        mode={channelDialog?.mode ?? 'create'}
        channel={channelDialog?.mode === 'edit' ? channelDialog.channel : null}
        projects={channelProjectOptions}
        onOpenChange={(open) => {
          if (!open) setChannelDialog(null);
        }}
        onSubmit={handleSubmitChannelForm}
      />

      <VyChannelArchiveDialog
        channel={archivingChannel}
        onOpenChange={(open) => {
          if (!open) setArchivingChannel(null);
        }}
        onConfirm={handleConfirmArchiveChannel}
      />
    </div>
  );
}
