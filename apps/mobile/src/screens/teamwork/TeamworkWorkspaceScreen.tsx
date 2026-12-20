// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Teamwork workspace tab (issue #10091):
// hosts My Work (Overdue / Today / Next 7 days, encrypted read cache, 1-tap complete & quick reschedule)
// and Offline Quick Capture (private to-do & private note persisted in secure storage with idempotent reconnect sync).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, AppState, Text, View } from 'react-native';
import type { TeamworkDeepLinkRoute } from '../../push/deep-link.ts';
import { deviceCrypto } from '../../platform/crypto.ts';
import {
  clientFor,
  session,
  t,
  teamworkCache,
  teamworkCaptureQueue,
  teamworkProjectsCache,
} from '../../runtime.ts';
import {
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type {
  CachedMyWorkSnapshot,
  CachedMyWorkTodo,
  CachedProjectAlertsSnapshot,
} from './cache.ts';
import {
  applyTodoCompletedToSnapshot,
  applyTodoRescheduledToSnapshot,
  canUseTeamwork,
  completeMyWorkTodo,
  countProjectAlerts,
  groupMyWorkItems,
  isOrgManagerRole,
  loadMyWorkFromServer,
  loadProjectAlertsFromServer,
  rescheduleMyWorkTodo,
  resolveDeviceTimeZone,
  resolveTeamworkDeepLink,
  toCachedMyWorkSnapshot,
  todayIsoInTimeZone,
  type TeamworkSubTab,
} from './model.ts';
import { MyWorkMobileView, type TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import { ProjectsAlertsView } from './ProjectsAlertsView.tsx';
import {
  ProjectsPulseView,
  type ProjectCatchupSlotContext,
} from './ProjectsPulseView.tsx';
import type {
  CachedProjectBoardTask,
  CachedTaskStatus,
  CachedTeamworkProjectsSnapshot,
} from './projects-cache.ts';
import {
  applyTaskCommentCountIncrement,
  applyTaskStatusPatchToSnapshot,
  commentOnProjectTaskOnServer,
  computeToggleTaskStatus,
  createTaskActionLock,
  loadActiveProjectsPulseFromServer,
  loadProjectBoardFromServer,
  loadProjectTaskCommentsFromServer,
  mergeBoardIntoSnapshot,
  setProjectTaskStatusOnServer,
  taskStatusLabelKey,
  toCachedProjectBoardSnapshot,
  toCachedProjectsListSnapshot,
  type ProjectTaskCommentItem,
} from './projects-model.ts';
import {
  MAX_OFFLINE_CAPTURE_ITEMS,
  flushTeamworkCaptureQueue,
  type OfflineCaptureKind,
  type QueuedTeamworkCaptureItem,
  type TeamworkQueueScope,
} from './offline-queue.ts';
import { QuickCaptureSheet, type QuickCaptureSubmitDraft } from './QuickCaptureSheet.tsx';
import { VyDailyBriefCard } from './VyDailyBriefCard.tsx';

export interface TeamworkWorkspaceScreenProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  orgName: string;
  role: OrgRole;
  userId: string | null;
  locale: Locale;
  canSwitchOrg: boolean;
  onSwitchOrg: () => void;
  isActiveTab?: boolean;
  isReadOnly?: boolean;
  initialTeamworkRoute?: TeamworkDeepLinkRoute | null;
  onInitialTeamworkRouteConsumed?: () => void;
  onPendingCountChange?: (count: number) => void;
  onAlertCountChange?: (count: number) => void;
  onOpenApprovals?: () => void;
  /** Extension slot reserved for Slice 3 @Vy Mobile Daily Brief; core works 100% when omitted. */
  dailyBriefSlot?: ReactNode;
  /** Render-prop variant for Slice 3 @Vy Mobile Daily Brief to read live alert/sync counts. */
  renderDailyBriefSlot?: (context: { alertCount: number; pendingSyncCount: number }) => ReactNode;
  /** Extension slot reserved for Wave 34C Slice 3 project catch-up header card; core works 100% when omitted. */
  renderProjectCatchupSlot?: ((context: ProjectCatchupSlotContext) => ReactNode) | undefined;
}

export function TeamworkWorkspaceScreen(props: TeamworkWorkspaceScreenProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    role,
    userId,
    locale,
    canSwitchOrg,
    onSwitchOrg,
    isActiveTab = true,
    isReadOnly = false,
    initialTeamworkRoute = null,
    onInitialTeamworkRouteConsumed,
    onPendingCountChange,
    onAlertCountChange,
    onOpenApprovals,
    dailyBriefSlot,
    renderDailyBriefSlot,
    renderProjectCatchupSlot,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const timeZone = useMemo(() => resolveDeviceTimeZone(), []);
  const allowed = canUseTeamwork(role);

  const [subTab, setSubTab] = useState<TeamworkSubTab>('my-work');
  const [captureDefaultKind, setCaptureDefaultKind] = useState<OfflineCaptureKind>('todo');
  const [activeProjectFilterId, setActiveProjectFilterId] = useState<string | null>(null);
  const [cachedSnapshot, setCachedSnapshot] = useState<CachedMyWorkSnapshot | null>(null);
  const [cachedAlerts, setCachedAlerts] = useState<CachedProjectAlertsSnapshot | null>(null);
  const [projectsSnapshot, setProjectsSnapshot] = useState<CachedTeamworkProjectsSnapshot | null>(
    null,
  );
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [busyTaskIds, setBusyTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [commentingTaskIds, setCommentingTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const [taskCommentsByTaskId, setTaskCommentsByTaskId] = useState<
    Record<string, readonly ProjectTaskCommentItem[]>
  >({});
  const [loadingCommentsTaskIds, setLoadingCommentsTaskIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [commentsErrorByTaskId, setCommentsErrorByTaskId] = useState<Record<string, string | null>>(
    {},
  );
  const [projectsFeedback, setProjectsFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [verifiedOrgId, setVerifiedOrgId] = useState<string | null>(orgId);
  const [queuedItems, setQueuedItems] = useState<QueuedTeamworkCaptureItem[]>([]);
  const [submittingCapture, setSubmittingCapture] = useState(false);
  const [syncingQueue, setSyncingQueue] = useState(false);
  const [completingTodoId, setCompletingTodoId] = useState<string | null>(null);
  const [reschedulingTodoId, setReschedulingTodoId] = useState<string | null>(null);
  const [verifyingMfa, setVerifyingMfa] = useState(false);
  const [mfaFeedback, setMfaFeedback] = useState<string | null>(null);
  const [myWorkFeedback, setMyWorkFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [captureFeedback, setCaptureFeedback] = useState<TeamworkFeedbackBanner | null>(null);
  const [hydratingLocal, setHydratingLocal] = useState(true);
  const [todayIso, setTodayIso] = useState(() => todayIsoInTimeZone(timeZone));

  const effectiveOrgId = orgId ?? verifiedOrgId;
  const activeScopeRef = useRef({ serverUrl, orgId: effectiveOrgId, orgSlug, userId });
  activeScopeRef.current = { serverUrl, orgId: effectiveOrgId, orgSlug, userId };
  const projectsSnapshotRef = useRef<CachedTeamworkProjectsSnapshot | null>(projectsSnapshot);
  projectsSnapshotRef.current = projectsSnapshot;
  const taskActionLockRef = useRef(createTaskActionLock());
  const commentingTaskIdsRef = useRef<Set<string>>(new Set());
  const loadingCommentsTaskIdsRef = useRef<Set<string>>(new Set());
  const onPendingCountChangeRef = useRef(onPendingCountChange);
  onPendingCountChangeRef.current = onPendingCountChange;
  const lastProjectsTenantKeyRef = useRef<string | null>(null);

  const isScopeStillActive = useCallback((): boolean => {
    const cur = session.state();
    if (cur.status !== 'active') return false;
    if (cur.serverUrl !== serverUrl || cur.orgSlug !== orgSlug) return false;
    const bound = session.boundUserId();
    if (userId && bound && bound !== userId) return false;
    const ref = activeScopeRef.current;
    return ref.serverUrl === serverUrl && ref.orgSlug === orgSlug && ref.userId === userId;
  }, [serverUrl, orgSlug, userId]);

  const queueScope: TeamworkQueueScope | null = useMemo(() => {
    if (!effectiveOrgId || !userId) return null;
    return { serverUrl, orgId: effectiveOrgId, orgSlug, userId };
  }, [serverUrl, effectiveOrgId, orgSlug, userId]);

  // Keep local date fresh on foreground resume so Overdue / Today / Next 7 days roll over cleanly.
  useEffect(() => {
    setTodayIso(todayIsoInTimeZone(timeZone));
  }, [timeZone, isActiveTab]);

  // Hydrate encrypted My Work cache, Project Alerts cache, and offline quick-capture queue for this exact (serverUrl, orgId, userId) scope.
  useEffect(() => {
    let cancelled = false;
    const tenantKey = allowed && userId ? `${serverUrl}|${orgSlug.toLowerCase()}|${userId}` : null;
    const tenantChanged = lastProjectsTenantKeyRef.current !== tenantKey;
    lastProjectsTenantKeyRef.current = tenantKey;

    setHydratingLocal(true);
    setVerifiedOrgId(orgId);
    setCachedSnapshot(null);
    setCachedAlerts(null);
    setProjectsSnapshot(null);
    if (tenantChanged) {
      setSelectedProjectId(null);
      setBusyTaskIds(new Set());
      commentingTaskIdsRef.current = new Set();
      setCommentingTaskIds(new Set());
      setTaskCommentsByTaskId({});
      loadingCommentsTaskIdsRef.current = new Set();
      setLoadingCommentsTaskIds(new Set());
      setCommentsErrorByTaskId({});
      setProjectsFeedback(null);
      taskActionLockRef.current = createTaskActionLock();
    }
    setQueuedItems([]);
    onPendingCountChangeRef.current?.(0);

    if (!allowed || !userId) {
      setHydratingLocal(false);
      return;
    }

    void (async () => {
      try {
        let resolvedOrg = orgId;
        let loadedSnapshot: CachedMyWorkSnapshot | null = null;
        let loadedAlerts: CachedProjectAlertsSnapshot | null = null;
        let loadedProjects: CachedTeamworkProjectsSnapshot | null = null;
        if (resolvedOrg) {
          loadedSnapshot = await teamworkCache.load({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
          loadedAlerts = await teamworkCache.loadAlerts({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
          loadedProjects = await teamworkProjectsCache.load({
            serverUrl,
            orgId: resolvedOrg,
            userId,
          });
        } else {
          resolvedOrg = await teamworkCache.resolveVerifiedOrgId(serverUrl, orgSlug, userId);
          loadedSnapshot = await teamworkCache.loadByVerifiedSlug(serverUrl, orgSlug, userId);
          loadedAlerts = await teamworkCache.loadAlertsByVerifiedSlug(serverUrl, orgSlug, userId);
          loadedProjects = await teamworkProjectsCache.loadByVerifiedSlug(
            serverUrl,
            orgSlug,
            userId,
          );
          if (!resolvedOrg && loadedProjects?.orgId) {
            resolvedOrg = loadedProjects.orgId;
          }
        }

        const loadedQueue = resolvedOrg
          ? await teamworkCaptureQueue.load({
              serverUrl,
              orgId: resolvedOrg,
              orgSlug,
              userId,
            })
          : [];

        if (cancelled) return;
        setVerifiedOrgId(resolvedOrg);
        setCachedSnapshot(loadedSnapshot);
        setCachedAlerts(loadedAlerts);
        setProjectsSnapshot(loadedProjects);
        setQueuedItems(loadedQueue);
        onPendingCountChangeRef.current?.(loadedQueue.length);
      } finally {
        if (!cancelled) setHydratingLocal(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allowed, serverUrl, orgId, orgSlug, userId]);

  // Apply deep links (/my-work, /projects, /notes).
  useEffect(() => {
    if (!initialTeamworkRoute) return;
    const resolved = resolveTeamworkDeepLink(initialTeamworkRoute, orgSlug);
    if (resolved) {
      setSubTab(resolved.subTab);
      if (resolved.subTab === 'projects') {
        setSelectedProjectId(resolved.projectId);
        setActiveProjectFilterId(null);
      } else {
        setActiveProjectFilterId(resolved.projectId);
      }
      if (resolved.showNotesBanner) {
        setCaptureDefaultKind('note');
        setCaptureFeedback({ tone: 'info', text: t('teamwork.deepLink.notesBanner') });
      }
    }
    onInitialTeamworkRouteConsumed?.();
  }, [initialTeamworkRoute, orgSlug, onInitialTeamworkRouteConsumed]);

  const myWorkQueryKey = useMemo(
    () => ['teamwork', 'myWork', serverUrl, orgId ?? '', orgSlug, userId ?? '', timeZone] as const,
    [serverUrl, orgId, orgSlug, userId, timeZone],
  );

  const alertsQueryKey = useMemo(
    () => ['teamwork', 'projectAlerts', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const projectsListQueryKey = useMemo(
    () => ['teamwork', 'projectsPulse', serverUrl, orgId ?? '', orgSlug, userId ?? '', role] as const,
    [serverUrl, orgId, orgSlug, userId, role],
  );

  const projectBoardQueryKey = useMemo(
    () =>
      [
        'teamwork',
        'projectBoard',
        serverUrl,
        orgId ?? '',
        orgSlug,
        userId ?? '',
        role,
        selectedProjectId ?? '',
      ] as const,
    [serverUrl, orgId, orgSlug, userId, role, selectedProjectId],
  );

  const myWorkQuery = useQuery({
    queryKey: myWorkQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId),
    retry: false,
    queryFn: async () => {
      const startEpoch = teamworkCache.epoch();
      const outcome = await loadMyWorkFromServer({
        client,
        timeZone,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          orgId &&
          userId &&
          (outcome.kind === 'forbidden' || outcome.kind === 'module-disabled' || outcome.kind === 'auth')
        ) {
          void teamworkCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setCachedSnapshot(null);
          }
        }
        return outcome;
      }
      if (orgId && userId && isScopeStillActive()) {
        const snapshotData = toCachedMyWorkSnapshot({
          serverUrl,
          orgId,
          orgSlug,
          userId,
          timeZone,
          savedAt: Date.now(),
          data: outcome.value,
        });
        setCachedSnapshot({ v: 1, ...snapshotData });
        setTodayIso(todayIsoInTimeZone(timeZone));
        try {
          await teamworkCache.save(snapshotData, { expectedEpoch: startEpoch });
        } catch {
          // Cache persistence is best-effort and must never hide fresh server data.
        }
      }
      return outcome;
    },
  });

  const alertsQuery = useQuery({
    queryKey: alertsQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const startAlertsEpoch = teamworkCache.alertsEpoch();
      const outcome = await loadProjectAlertsFromServer({
        client,
        role,
        serverUrl,
        orgId,
        orgSlug,
        userId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkCache.clearAlertsScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setCachedAlerts(null);
          }
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        setCachedAlerts(outcome.value);
        if (!outcome.partial) {
          const { v: _version, ...withoutVersion } = outcome.value;
          try {
            await teamworkCache.saveAlerts(withoutVersion, { expectedEpoch: startAlertsEpoch });
          } catch {
            // Cache persistence is best-effort and must never hide live alerts.
          }
        }
      }
      return outcome;
    },
  });

  const projectsListQuery = useQuery({
    queryKey: projectsListQueryKey,
    enabled: Boolean(allowed && !isReadOnly && orgId && userId && subTab === 'projects'),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const startEpoch = teamworkProjectsCache.epoch();
      const outcome = await loadActiveProjectsPulseFromServer({
        client,
        role,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (
          outcome.kind === 'auth' ||
          outcome.kind === 'forbidden' ||
          outcome.kind === 'module-disabled'
        ) {
          void teamworkProjectsCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setProjectsSnapshot(null);
          }
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const snapshotData = toCachedProjectsListSnapshot({
          serverUrl,
          orgId,
          orgSlug,
          userId,
          savedAt: Date.now(),
          data: outcome.value,
          existingBoards: projectsSnapshotRef.current?.boards ?? [],
        });
        setProjectsSnapshot((prev) => ({
          v: 1,
          ...snapshotData,
          boards: prev?.boards ?? snapshotData.boards,
        }));
        try {
          const { boards: _ignoredBoards, ...listPayload } = snapshotData;
          await teamworkProjectsCache.saveProjectsList(listPayload, { expectedEpoch: startEpoch });
        } catch {
          // Cache persistence is best-effort and must never hide fresh project data.
        }
      }
      return outcome;
    },
  });

  const projectBoardQuery = useQuery({
    queryKey: projectBoardQueryKey,
    enabled: Boolean(
      allowed && !isReadOnly && orgId && userId && subTab === 'projects' && selectedProjectId,
    ),
    retry: false,
    queryFn: async () => {
      if (!orgId || !userId || !selectedProjectId) {
        return { ok: false as const, kind: 'auth' as const, code: null, message: null };
      }
      const targetProjectId = selectedProjectId;
      const startEpoch = teamworkProjectsCache.epoch();
      const outcome = await loadProjectBoardFromServer({
        client,
        role,
        projectId: targetProjectId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (outcome.kind === 'auth' || outcome.kind === 'module-disabled') {
          void teamworkProjectsCache.clearScope({ serverUrl, orgId, userId });
          if (isScopeStillActive()) {
            setProjectsSnapshot(null);
          }
        } else if (
          (outcome.kind === 'forbidden' || outcome.kind === 'not-found') &&
          isScopeStillActive()
        ) {
          void teamworkProjectsCache
            .removeBoard({ serverUrl, orgId, userId }, targetProjectId)
            .catch(() => undefined);
          setProjectsSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  boards: prev.boards.filter((b) => b.projectId !== targetProjectId),
                }
              : prev,
          );
        }
        return outcome;
      }
      if (isScopeStillActive()) {
        const cachedBoard = toCachedProjectBoardSnapshot(outcome.value, Date.now());
        const nextSnap = mergeBoardIntoSnapshot(
          projectsSnapshotRef.current,
          { serverUrl, orgId, orgSlug, userId },
          cachedBoard,
        );
        setProjectsSnapshot(nextSnap);
        try {
          await teamworkProjectsCache.saveBoard(
            { serverUrl, orgId, orgSlug, userId },
            cachedBoard,
            { expectedEpoch: startEpoch },
          );
        } catch {
          // Cache persistence is best-effort and must never hide fresh board tasks.
        }
      }
      return outcome;
    },
  });

  const runQueueFlush = useCallback(
    async (options: { forceRetry: boolean; showFeedback: boolean }) => {
      if (!allowed || isReadOnly || !effectiveOrgId || !userId || !queueScope) return;
      setSyncingQueue(true);
      try {
        const result = await flushTeamworkCaptureQueue({
          queue: teamworkCaptureQueue,
          scope: queueScope,
          client,
          forceRetry: options.forceRetry,
          isScopeStillActive,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive() || result.stoppedReason === 'stale') return;
        setQueuedItems(result.items);
        onPendingCountChange?.(result.items.length);

        if (result.syncedTodos > 0) {
          void qc.invalidateQueries({ queryKey: myWorkQueryKey });
        }

        if (options.showFeedback) {
          if (result.syncedCount > 0 && result.remainingCount === 0) {
            const text = t('teamwork.capture.feedback.flushDone', {
              count: String(result.syncedCount),
            });
            setCaptureFeedback({ tone: 'info', text });
            setMyWorkFeedback({ tone: 'info', text });
          } else if (result.syncedCount > 0 && result.remainingCount > 0) {
            const text = t('teamwork.capture.feedback.flushPartial', {
              synced: String(result.syncedCount),
              remaining: String(result.remainingCount),
            });
            setCaptureFeedback({ tone: 'warn', text });
            setMyWorkFeedback({ tone: 'warn', text });
          } else if (result.stoppedReason === 'offline') {
            setCaptureFeedback({ tone: 'warn', text: t('teamwork.capture.feedback.queuedOffline') });
          } else if (result.stoppedReason === 'mfa') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (result.stoppedReason === 'auth') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else if (result.stoppedReason === 'module_off') {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.moduleOff') });
          } else if (result.remainingCount > 0 && result.items.some((item) => item.status === 'failed')) {
            setCaptureFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
          }
        }
      } catch {
        if (options.showFeedback && isScopeStillActive()) {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.capture.feedback.saveFailed') });
        }
      } finally {
        setSyncingQueue(false);
      }
    },
    [
      allowed,
      isReadOnly,
      effectiveOrgId,
      userId,
      queueScope,
      client,
      isScopeStillActive,
      onPendingCountChange,
      qc,
      myWorkQueryKey,
    ],
  );

  // Keep a ref to latest queued items so AppState listeners and one-shot reconnect flushes never loop.
  const queuedItemsRef = useRef<QueuedTeamworkCaptureItem[]>(queuedItems);
  queuedItemsRef.current = queuedItems;
  const submittingRef = useRef(false);

  // Auto-flush pending captures once per online scope hydration or when transitioning from offline/read-only to online.
  const wasReadOnlyRef = useRef(isReadOnly);
  const autoFlushedScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (isReadOnly) {
      wasReadOnlyRef.current = true;
      return;
    }
    if (!allowed || !effectiveOrgId || !userId || hydratingLocal) return;
    const wasReadOnly = wasReadOnlyRef.current;
    wasReadOnlyRef.current = false;
    const scopeToken = `${serverUrl}|${effectiveOrgId}|${orgSlug}|${userId}`;
    const pendingItems = queuedItemsRef.current;
    if (pendingItems.length === 0) {
      autoFlushedScopeRef.current = scopeToken;
      return;
    }
    const transitionedOnline = wasReadOnly;
    const firstHydratedOnline = autoFlushedScopeRef.current !== scopeToken;
    if (!transitionedOnline && !firstHydratedOnline) return;
    autoFlushedScopeRef.current = scopeToken;
    const hasPending = pendingItems.some((item) => item.status === 'pending');
    if (transitionedOnline || hasPending) {
      void runQueueFlush({ forceRetry: transitionedOnline, showFeedback: false });
    }
  }, [allowed, isReadOnly, serverUrl, effectiveOrgId, orgSlug, userId, hydratingLocal, runQueueFlush]);

  // Flush pending captures, refresh local day rollover, and clear stale offline state when app returns to foreground.
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') return;
      setTodayIso(todayIsoInTimeZone(timeZone));
      if (!allowed || isReadOnly || !effectiveOrgId || !userId) return;
      void qc.invalidateQueries({ queryKey: myWorkQueryKey });
      void qc.invalidateQueries({ queryKey: alertsQueryKey });
      if (subTab === 'projects') {
        void qc.invalidateQueries({ queryKey: projectsListQueryKey });
        if (selectedProjectId) {
          void qc.invalidateQueries({ queryKey: projectBoardQueryKey });
        }
      }
      if (queuedItemsRef.current.some((item) => item.status === 'pending')) {
        void runQueueFlush({ forceRetry: false, showFeedback: false });
      }
    });
    return () => subscription.remove();
  }, [
    allowed,
    isReadOnly,
    effectiveOrgId,
    userId,
    runQueueFlush,
    timeZone,
    qc,
    myWorkQueryKey,
    alertsQueryKey,
    projectsListQueryKey,
    projectBoardQueryKey,
    subTab,
    selectedProjectId,
  ]);

  async function handleVerifyMfa() {
    if (verifyingMfa) return;
    setVerifyingMfa(true);
    setMfaFeedback(null);
    try {
      const res = await session.stepUpMfa();
      if (!res.ok) {
        setMfaFeedback(
          res.reason === 'cancelled'
            ? t('stepUp.mfaCancelled')
            : res.reason === 'account-mismatch'
              ? t('stepUp.accountMismatch')
              : t('stepUp.mfaFailed'),
        );
        return;
      }
      await Promise.all([
        myWorkQuery.refetch(),
        alertsQuery.refetch(),
        ...(subTab === 'projects' ? [projectsListQuery.refetch()] : []),
        ...(subTab === 'projects' && selectedProjectId ? [projectBoardQuery.refetch()] : []),
      ]);
      if (queuedItems.length > 0) {
        await runQueueFlush({ forceRetry: true, showFeedback: true });
      }
    } finally {
      setVerifyingMfa(false);
    }
  }

  async function handleCompleteTodo(todo: CachedMyWorkTodo) {
    if (isReadOnly || !orgId || !userId) {
      setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
      return;
    }
    if (completingTodoId || reschedulingTodoId) return;
    setCompletingTodoId(todo.id);
    setMyWorkFeedback(null);
    const startEpoch = teamworkCache.epoch();
    try {
      const outcome = await completeMyWorkTodo({
        client,
        todoId: todo.id,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
        } else if (outcome.kind === 'conflict') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.feedback.conflict') });
          void myWorkQuery.refetch();
        } else if (outcome.kind === 'mfa') {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
        }
        return;
      }

      if (cachedSnapshot) {
        const nextSnap = applyTodoCompletedToSnapshot(cachedSnapshot, todo.id);
        setCachedSnapshot(nextSnap);
        const { v: _version, ...withoutVersion } = nextSnap;
        void teamworkCache.save(withoutVersion, { expectedEpoch: startEpoch }).catch(() => undefined);
      }

      const nextOccurrenceDue = outcome.value.nextDueOn ?? null;
      setMyWorkFeedback({
        tone: 'info',
        text: nextOccurrenceDue
          ? t('teamwork.feedback.completedRecurring', {
              title: todo.title,
              nextDate: formatDateShort(nextOccurrenceDue, locale),
            })
          : t('teamwork.feedback.completed', { title: todo.title }),
      });
      void myWorkQuery.refetch();
    } finally {
      setCompletingTodoId(null);
    }
  }

  async function handleRescheduleTodo(todo: CachedMyWorkTodo, dueOn: string) {
    if (isReadOnly || !orgId || !userId) {
      setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
      return;
    }
    if (completingTodoId || reschedulingTodoId) return;
    setReschedulingTodoId(todo.id);
    setMyWorkFeedback(null);
    const startEpoch = teamworkCache.epoch();
    try {
      const outcome = await rescheduleMyWorkTodo({
        client,
        todoId: todo.id,
        dueOn,
        expectedRevision: todo.revision,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.action.networkRequired') });
        } else if (outcome.kind === 'conflict') {
          setMyWorkFeedback({ tone: 'warn', text: t('teamwork.feedback.conflict') });
          void myWorkQuery.refetch();
        } else if (outcome.kind === 'mfa') {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else {
          setMyWorkFeedback({ tone: 'danger', text: t('teamwork.feedback.actionFailed') });
        }
        return;
      }

      if (cachedSnapshot) {
        const nextSnap = applyTodoRescheduledToSnapshot(cachedSnapshot, todo.id, dueOn, todayIso);
        setCachedSnapshot(nextSnap);
        const { v: _version, ...withoutVersion } = nextSnap;
        void teamworkCache.save(withoutVersion, { expectedEpoch: startEpoch }).catch(() => undefined);
      }

      setMyWorkFeedback({
        tone: 'info',
        text: t('teamwork.feedback.rescheduled', {
          title: todo.title,
          date: formatDateShort(dueOn, locale),
        }),
      });
      void myWorkQuery.refetch();
    } finally {
      setReschedulingTodoId(null);
    }
  }

  async function handleQuickCaptureSubmit(draft: QuickCaptureSubmitDraft): Promise<boolean> {
    if (submittingRef.current) return false;
    if (!queueScope) {
      setCaptureFeedback({ tone: 'warn', text: t('teamwork.capture.syncScopeRequired') });
      return false;
    }
    submittingRef.current = true;
    setSubmittingCapture(true);
    setCaptureFeedback(null);
    const startEpoch = teamworkCaptureQueue.epoch();
    try {
      const enqueued = await teamworkCaptureQueue.enqueue(
        queueScope,
        {
          kind: draft.kind,
          title: draft.title,
          body: draft.body,
          dueOn: draft.dueOn,
          timeZone,
          priority: draft.priority,
        },
        { crypto: deviceCrypto, now: () => Date.now() },
        { expectedEpoch: startEpoch, isScopeStillActive },
      );
      if (!isScopeStillActive()) return false;
      if (!enqueued.ok) {
        if (enqueued.reason === 'queue_full') {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.validation.queueFull', {
              max: String(MAX_OFFLINE_CAPTURE_ITEMS),
            }),
          });
        } else if (enqueued.reason === 'too_large') {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.validation.queueTooLarge'),
          });
        } else {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.capture.feedback.saveFailed'),
          });
        }
        return false;
      }

      setQueuedItems(enqueued.items);
      onPendingCountChange?.(enqueued.items.length);

      if (!isReadOnly && effectiveOrgId && userId) {
        setSyncingQueue(true);
        let flushed;
        try {
          flushed = await flushTeamworkCaptureQueue({
            queue: teamworkCaptureQueue,
            scope: queueScope,
            client,
            forceRetry: false,
            isScopeStillActive,
            onKernelError: (err) => void session.reportKernelError(err),
          });
        } catch {
          if (isScopeStillActive()) {
            setCaptureFeedback({
              tone: 'warn',
              text: t('teamwork.capture.feedback.queuedOffline'),
            });
          }
          return true;
        } finally {
          setSyncingQueue(false);
        }
        if (!isScopeStillActive() || flushed.stoppedReason === 'stale') return true;
        setQueuedItems(flushed.items);
        onPendingCountChange?.(flushed.items.length);
        if (flushed.syncedTodos > 0) {
          void qc.invalidateQueries({ queryKey: myWorkQueryKey });
        }
        if (flushed.syncedCount > 0 && flushed.remainingCount === 0) {
          setCaptureFeedback({ tone: 'info', text: t('teamwork.capture.feedback.synced') });
        } else if (flushed.syncedCount > 0 && flushed.remainingCount > 0) {
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.capture.feedback.flushPartial', {
              synced: String(flushed.syncedCount),
              remaining: String(flushed.remainingCount),
            }),
          });
        } else if (flushed.stoppedReason === 'mfa') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (flushed.stoppedReason === 'auth') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
        } else if (flushed.stoppedReason === 'module_off') {
          setCaptureFeedback({ tone: 'danger', text: t('teamwork.moduleOff') });
        } else if (flushed.stoppedReason === 'offline' || flushed.stoppedReason === 'busy') {
          setCaptureFeedback({
            tone: 'warn',
            text: t('teamwork.capture.feedback.queuedOffline'),
          });
        } else {
          setCaptureFeedback({
            tone: 'danger',
            text: t('teamwork.feedback.actionFailed'),
          });
        }
      } else {
        setCaptureFeedback({
          tone: 'warn',
          text: t('teamwork.capture.feedback.queuedOffline'),
        });
      }
      return true;
    } finally {
      submittingRef.current = false;
      setSubmittingCapture(false);
    }
  }

  async function handleRemoveQueuedItem(itemId: string) {
    if (!queueScope) return;
    const startEpoch = teamworkCaptureQueue.epoch();
    const remaining = await teamworkCaptureQueue.remove(queueScope, itemId, {
      expectedEpoch: startEpoch,
      isScopeStillActive,
    });
    if (!isScopeStillActive()) return;
    setQueuedItems(remaining);
    onPendingCountChange?.(remaining.length);
  }

  async function handleRetryQueuedItem(itemId: string) {
    if (!queueScope) return;
    const startEpoch = teamworkCaptureQueue.epoch();
    const reset = await teamworkCaptureQueue.update(
      queueScope,
      (items) => ({
        write: true,
        items: items.map((item) =>
          item.id === itemId
            ? {
                ...item,
                status: 'pending' as const,
                attempts: 0,
                nextRetryAt: null,
                retryable: true,
                updatedAt: Date.now(),
              }
            : item,
        ),
      }),
      { expectedEpoch: startEpoch, isScopeStillActive },
    );
    if (!isScopeStillActive()) return;
    setQueuedItems(reset.items);
    await runQueueFlush({ forceRetry: true, showFeedback: true });
  }

  async function handleUpdateProjectTaskStatus(
    projectId: string,
    task: CachedProjectBoardTask,
    nextStatus: CachedTaskStatus,
  ) {
    if (isReadOnly || !orgId || !userId) {
      setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
      return;
    }
    if (task.status === nextStatus) return;
    const lock = taskActionLockRef.current;
    if (!lock.tryAcquire(task.id)) return;
    setBusyTaskIds(lock.lockedIds());
    setProjectsFeedback(null);

    const previousStatus = task.status;
    const startEpoch = teamworkProjectsCache.epoch();

    setProjectsSnapshot((prev) =>
      prev ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, nextStatus).snapshot : prev,
    );

    try {
      const outcome = await setProjectTaskStatusOnServer({
        client,
        role,
        taskId: task.id,
        status: nextStatus,
        crypto: deviceCrypto,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        // Roll back only this task's status so concurrent edits on other tasks remain intact.
        setProjectsSnapshot((prev) =>
          prev
            ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, previousStatus).snapshot
            : prev,
        );
        if (outcome.kind === 'offline') {
          setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
        } else if (outcome.kind === 'mfa') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (outcome.kind === 'forbidden') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
        } else {
          setProjectsFeedback({
            tone: 'danger',
            text: t('teamwork.projects.feedback.statusFailed'),
          });
        }
        return;
      }

      const confirmedSnapshot = projectsSnapshotRef.current
        ? applyTaskStatusPatchToSnapshot(
            projectsSnapshotRef.current,
            projectId,
            task.id,
            outcome.value.status,
          ).snapshot
        : null;
      setProjectsSnapshot((prev) =>
        prev
          ? applyTaskStatusPatchToSnapshot(prev, projectId, task.id, outcome.value.status).snapshot
          : prev,
      );
      if (confirmedSnapshot) {
        const { v: _version, ...withoutVersion } = confirmedSnapshot;
        void teamworkProjectsCache
          .save(withoutVersion, { expectedEpoch: startEpoch })
          .catch(() => undefined);
      }

      setProjectsFeedback({
        tone: 'info',
        text: t('teamwork.projects.feedback.statusUpdated', {
          title: task.title,
          status: t(taskStatusLabelKey(outcome.value.status)),
        }),
      });
      void projectBoardQuery.refetch();
      void projectsListQuery.refetch();
      void myWorkQuery.refetch();
    } finally {
      lock.release(task.id);
      if (isScopeStillActive()) {
        setBusyTaskIds(lock.lockedIds());
      }
    }
  }

  async function handleExpandTaskComments(
    taskId: string,
    ensuredComment?: ProjectTaskCommentItem,
  ) {
    if (isReadOnly || !orgId || !userId) return;
    if (loadingCommentsTaskIdsRef.current.has(taskId)) return;
    loadingCommentsTaskIdsRef.current.add(taskId);
    setLoadingCommentsTaskIds(new Set(loadingCommentsTaskIdsRef.current));
    setCommentsErrorByTaskId((prev) => ({ ...prev, [taskId]: null }));
    try {
      const outcome = await loadProjectTaskCommentsFromServer({
        client,
        role,
        taskId,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        setCommentsErrorByTaskId((prev) => ({
          ...prev,
          [taskId]:
            outcome.kind === 'offline'
              ? t('teamwork.projects.comments.offlineHint')
              : t('teamwork.projects.comments.loadError'),
        }));
        return;
      }
      const merged =
        ensuredComment && !outcome.value.some((c) => c.id === ensuredComment.id)
          ? [ensuredComment, ...outcome.value].slice(0, 10)
          : outcome.value;
      setTaskCommentsByTaskId((prev) => ({ ...prev, [taskId]: merged }));
    } finally {
      loadingCommentsTaskIdsRef.current.delete(taskId);
      if (isScopeStillActive()) {
        setLoadingCommentsTaskIds(new Set(loadingCommentsTaskIdsRef.current));
      }
    }
  }

  async function handleSubmitTaskComment(
    projectId: string,
    taskId: string,
    body: string,
  ): Promise<boolean> {
    if (isReadOnly || !orgId || !userId) {
      setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
      return false;
    }
    if (commentingTaskIdsRef.current.has(taskId)) return false;
    commentingTaskIdsRef.current.add(taskId);
    setCommentingTaskIds(new Set(commentingTaskIdsRef.current));
    setProjectsFeedback(null);
    const startEpoch = teamworkProjectsCache.epoch();
    try {
      const outcome = await commentOnProjectTaskOnServer({
        client,
        role,
        taskId,
        body,
        crypto: deviceCrypto,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return false;
      if (!outcome.ok) {
        if (outcome.kind === 'offline') {
          setProjectsFeedback({ tone: 'warn', text: t('teamwork.projects.offlineWriteHint') });
        } else if (outcome.kind === 'mfa') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
        } else if (outcome.kind === 'forbidden') {
          setProjectsFeedback({ tone: 'danger', text: t('teamwork.error.forbidden') });
        } else {
          setProjectsFeedback({
            tone: 'danger',
            text: t('teamwork.projects.feedback.commentFailed'),
          });
        }
        return false;
      }

      const nextSnapshot = projectsSnapshotRef.current
        ? applyTaskCommentCountIncrement(projectsSnapshotRef.current, projectId, taskId)
        : null;
      setProjectsSnapshot((prev) =>
        prev ? applyTaskCommentCountIncrement(prev, projectId, taskId) : prev,
      );
      if (nextSnapshot) {
        const { v: _version, ...withoutVersion } = nextSnapshot;
        void teamworkProjectsCache
          .save(withoutVersion, { expectedEpoch: startEpoch })
          .catch(() => undefined);
      }

      const postedComment: ProjectTaskCommentItem = {
        id: outcome.value.commentId,
        body: body.trim(),
        authorType: 'user',
        tainted: false,
        createdAt: new Date().toISOString(),
      };
      setTaskCommentsByTaskId((prev) => {
        const existing = prev[taskId] ?? [];
        if (existing.some((c) => c.id === postedComment.id)) return prev;
        return { ...prev, [taskId]: [postedComment, ...existing].slice(0, 10) };
      });
      setProjectsFeedback({
        tone: 'info',
        text: t('teamwork.projects.feedback.commentPosted'),
      });
      void handleExpandTaskComments(taskId, postedComment);
      return true;
    } finally {
      commentingTaskIdsRef.current.delete(taskId);
      if (isScopeStillActive()) {
        setCommentingTaskIds(new Set(commentingTaskIdsRef.current));
      }
    }
  }

  const queryOutcome = myWorkQuery.data;
  const serverOffline = Boolean(queryOutcome && !queryOutcome.ok && queryOutcome.kind === 'offline');
  const isOfflineOrReadOnly = isReadOnly || serverOffline;

  const alertsOutcome = alertsQuery.data;
  const alertsServerOffline = Boolean(
    alertsOutcome && !alertsOutcome.ok && alertsOutcome.kind === 'offline',
  );
  const alertsOfflineOrReadOnly = isReadOnly || alertsServerOffline;

  const projectsOutcome = projectsListQuery.data;
  const projectBoardOutcome = projectBoardQuery.data;
  const projectsServerOffline = Boolean(
    (projectsOutcome && !projectsOutcome.ok && projectsOutcome.kind === 'offline') ||
      (selectedProjectId &&
        projectBoardOutcome &&
        !projectBoardOutcome.ok &&
        projectBoardOutcome.kind === 'offline'),
  );
  const projectsOfflineOrReadOnly = isReadOnly || projectsServerOffline;
  const isOrgManager = isOrgManagerRole(role);
  const selectedProjectBoard = useMemo(() => {
    if (!selectedProjectId) return null;
    const cached = projectsSnapshot?.boards.find((b) => b.projectId === selectedProjectId);
    if (cached) return cached;
    if (
      projectBoardOutcome &&
      projectBoardOutcome.ok &&
      projectBoardOutcome.value.project.id === selectedProjectId
    ) {
      return toCachedProjectBoardSnapshot(
        projectBoardOutcome.value,
        projectBoardQuery.dataUpdatedAt || Date.now(),
      );
    }
    return null;
  }, [selectedProjectId, projectsSnapshot, projectBoardOutcome, projectBoardQuery.dataUpdatedAt]);
  const cachedManagerStillValid =
    cachedAlerts?.isManagerScoped === true &&
    typeof cachedAlerts.cachedRole === 'string' &&
    cachedAlerts.cachedRole === role;
  const isManagerScoped = isOrgManagerRole(role) || cachedManagerStillValid;

  const alertCount = useMemo(
    () => countProjectAlerts(cachedAlerts, { isManagerScoped }),
    [cachedAlerts, isManagerScoped],
  );

  useEffect(() => {
    onAlertCountChange?.(alertCount);
  }, [alertCount, onAlertCountChange]);

  const handleFocusToday = useCallback(() => {
    setSubTab('my-work');
    setActiveProjectFilterId(null);
    setTodayIso(todayIsoInTimeZone(timeZone));
    if (!isReadOnly) {
      void myWorkQuery.refetch();
    }
  }, [timeZone, isReadOnly, myWorkQuery]);

  const handleOpenAlerts = useCallback(() => {
    setSubTab('alerts');
  }, []);

  const resolvedDailyBriefSlot = useMemo(() => {
    if (renderDailyBriefSlot) {
      return renderDailyBriefSlot({ alertCount, pendingSyncCount: queuedItems.length });
    }
    if (dailyBriefSlot !== undefined) {
      return dailyBriefSlot;
    }
    if (!allowed) return null;
    return (
      <VyDailyBriefCard
        serverUrl={serverUrl}
        orgId={effectiveOrgId}
        orgSlug={orgSlug}
        userId={userId}
        role={role}
        locale={locale}
        timeZone={timeZone}
        isActiveTab={
          isActiveTab && (subTab === 'my-work' || subTab === 'projects' || subTab === 'alerts')
        }
        isOfflineOrReadOnly={isOfflineOrReadOnly}
        onFocusToday={handleFocusToday}
        onOpenAlerts={handleOpenAlerts}
        onOpenApprovals={onOpenApprovals}
      />
    );
  }, [
    renderDailyBriefSlot,
    dailyBriefSlot,
    alertCount,
    queuedItems.length,
    allowed,
    serverUrl,
    effectiveOrgId,
    orgSlug,
    userId,
    role,
    locale,
    timeZone,
    isActiveTab,
    subTab,
    isOfflineOrReadOnly,
    handleFocusToday,
    handleOpenAlerts,
    onOpenApprovals,
  ]);

  const grouped = useMemo(
    () =>
      groupMyWorkItems({
        todos: cachedSnapshot?.todos ?? [],
        tasks: cachedSnapshot?.tasks ?? [],
        pendingCaptures: queuedItems,
        todayIso,
        timeZone,
        projectIdFilter: activeProjectFilterId,
      }),
    [cachedSnapshot, queuedItems, todayIso, timeZone, activeProjectFilterId],
  );

  if (!allowed) {
    return (
      <View style={[styles.scrollContent, { flex: 1 }]}>
        <Title>{t('teamwork.title')}</Title>
        <Banner tone="info">
          <Body>{t('teamwork.viewerBlocked')}</Body>
          {canSwitchOrg ? (
            <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
          ) : null}
        </Banner>
      </View>
    );
  }

  const blockingError =
    !isReadOnly && queryOutcome && !queryOutcome.ok && queryOutcome.kind !== 'offline'
      ? queryOutcome
      : null;
  const orgAccessBlocked =
    blockingError !== null &&
    (blockingError.kind === 'forbidden' || blockingError.kind === 'auth');
  const notesModuleDisabled =
    blockingError !== null && blockingError.kind === 'module-disabled';

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 12, gap: 10 }}>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Title>{t('teamwork.title')}</Title>
          </View>
          {!orgAccessBlocked && !notesModuleDisabled ? (
            <PrimaryButton
              label={t('teamwork.quickAddTrigger')}
              accessibilityLabel={t('teamwork.quickAddTriggerA11y')}
              onPress={() => {
                setCaptureDefaultKind('todo');
                setSubTab('quick-capture');
              }}
            />
          ) : null}
        </View>

        {!orgAccessBlocked ? (
          <View style={styles.actionsRow} accessibilityRole="tablist">
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.tabs.myWork')}
              selected={subTab === 'my-work'}
              onPress={() => setSubTab('my-work')}
            />
            <ChoiceChip
              accessibilityRole="tab"
              label={t('teamwork.tabs.projects')}
              selected={subTab === 'projects'}
              onPress={() => setSubTab('projects')}
            />
            <ChoiceChip
              accessibilityRole="tab"
              label={
                alertCount > 0
                  ? t('teamwork.tabs.alertsBadge', { count: String(alertCount) })
                  : t('teamwork.tabs.alerts')
              }
              selected={subTab === 'alerts'}
              onPress={() => setSubTab('alerts')}
            />
            {!notesModuleDisabled ? (
              <ChoiceChip
                accessibilityRole="tab"
                label={
                  queuedItems.length > 0
                    ? t('teamwork.tabs.quickCaptureBadge', { count: String(queuedItems.length) })
                    : t('teamwork.tabs.quickCapture')
                }
                selected={subTab === 'quick-capture'}
                onPress={() => setSubTab('quick-capture')}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {blockingError &&
      (orgAccessBlocked ||
        subTab === 'my-work' ||
        (subTab === 'quick-capture' && notesModuleDisabled)) ? (
        <View style={[styles.scrollContent, { flex: 1 }]}>
          <Banner tone="danger">
            <Body tone="danger">
              {blockingError.kind === 'mfa'
                ? t('teamwork.error.mfa')
                : blockingError.kind === 'module-disabled'
                  ? t('teamwork.moduleOff')
                  : blockingError.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : blockingError.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.error.generic')}
            </Body>
            {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
            <View style={styles.actionsRow}>
              {blockingError.kind === 'mfa' ? (
                <PrimaryButton
                  label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                  busy={verifyingMfa}
                  onPress={() => void handleVerifyMfa()}
                />
              ) : blockingError.kind !== 'module-disabled' ? (
                <PrimaryButton
                  label={t('teamwork.refresh')}
                  onPress={() => void myWorkQuery.refetch()}
                />
              ) : null}
              {canSwitchOrg ? (
                <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
              ) : null}
            </View>
          </Banner>
        </View>
      ) : subTab === 'projects' ? (
        !isReadOnly &&
        ((projectsOutcome && !projectsOutcome.ok && projectsOutcome.kind === 'module-disabled') ||
          (selectedProjectId &&
            projectBoardOutcome &&
            !projectBoardOutcome.ok &&
            projectBoardOutcome.kind === 'module-disabled')) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.projects.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                {isOrgManager && onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.projects.openApprovals')}
                    accessibilityLabel={t('teamwork.projects.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          projectsOutcome &&
          !projectsOutcome.ok &&
          projectsOutcome.kind !== 'offline' &&
          (projectsOutcome.kind === 'mfa' ||
            projectsOutcome.kind === 'auth' ||
            projectsOutcome.kind === 'forbidden' ||
            (!projectsSnapshot && !selectedProjectId)) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {projectsOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : projectsOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : projectsOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.projects.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {projectsOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void projectsListQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || projectsListQuery.isLoading) &&
          !projectsSnapshot &&
          !selectedProjectId ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.projects.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.projects.loading')}
            </Text>
          </View>
        ) : projectsOfflineOrReadOnly && !projectsSnapshot && !selectedProjectId ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.projects.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {isOrgManager && onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.projects.openApprovals')}
                    accessibilityLabel={t('teamwork.projects.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void projectsListQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (
          <ProjectsPulseView
            locale={locale}
            snapshot={projectsSnapshot}
            selectedProjectId={selectedProjectId}
            selectedBoard={selectedProjectBoard}
            boardLoading={Boolean(selectedProjectId && projectBoardQuery.isLoading)}
            boardNeedsMfa={Boolean(
              !isReadOnly &&
                selectedProjectId &&
                projectBoardOutcome &&
                !projectBoardOutcome.ok &&
                projectBoardOutcome.kind === 'mfa',
            )}
            verifyingMfa={verifyingMfa}
            mfaFeedback={mfaFeedback}
            onVerifyMfa={() => void handleVerifyMfa()}
            boardErrorText={
              !isReadOnly &&
              selectedProjectId &&
              projectBoardOutcome &&
              !projectBoardOutcome.ok &&
              projectBoardOutcome.kind !== 'offline'
                ? projectBoardOutcome.kind === 'not-found'
                  ? t('teamwork.projects.notFound')
                  : projectBoardOutcome.kind === 'mfa'
                    ? t('teamwork.error.mfa')
                    : projectBoardOutcome.kind === 'forbidden'
                      ? t('teamwork.error.forbidden')
                      : projectBoardOutcome.kind === 'auth'
                        ? t('teamwork.error.auth')
                        : t('teamwork.projects.boardErrorGeneric')
                : null
            }
            refreshing={
              selectedProjectId ? projectBoardQuery.isRefetching : projectsListQuery.isRefetching
            }
            isOfflineOrReadOnly={projectsOfflineOrReadOnly}
            isManager={isOrgManager}
            busyTaskIds={busyTaskIds}
            commentingTaskIds={commentingTaskIds}
            taskCommentsByTaskId={taskCommentsByTaskId}
            loadingCommentsTaskIds={loadingCommentsTaskIds}
            commentsErrorByTaskId={commentsErrorByTaskId}
            feedback={projectsFeedback}
            dailyBriefSlot={resolvedDailyBriefSlot}
            renderProjectCatchupSlot={renderProjectCatchupSlot}
            onRefresh={() => {
              if (!isReadOnly) {
                if (selectedProjectId) {
                  void projectBoardQuery.refetch();
                }
                void projectsListQuery.refetch();
              }
            }}
            onSelectProject={(projectId) => {
              setProjectsFeedback(null);
              setSelectedProjectId(projectId);
            }}
            onBackToProjectsList={() => {
              setProjectsFeedback(null);
              setSelectedProjectId(null);
            }}
            onOpenApprovals={onOpenApprovals}
            onToggleTaskStatus={(projectId, task) =>
              void handleUpdateProjectTaskStatus(
                projectId,
                task,
                computeToggleTaskStatus(task.status),
              )
            }
            onSelectTaskStatus={(projectId, task, status) =>
              void handleUpdateProjectTaskStatus(projectId, task, status)
            }
            onExpandTaskComments={(taskId) => void handleExpandTaskComments(taskId)}
            onSubmitTaskComment={handleSubmitTaskComment}
          />
        )
      ) : subTab === 'alerts' ? (
        !isReadOnly && alertsOutcome && !alertsOutcome.ok && alertsOutcome.kind === 'module-disabled' ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="info">
              <Body>{t('teamwork.alerts.moduleOff')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.alerts.openApprovals')}
                    accessibilityLabel={t('teamwork.alerts.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                <SecondaryButton
                  label={t('teamwork.alerts.backToMyWork')}
                  onPress={() => setSubTab('my-work')}
                />
              </View>
            </Banner>
          </View>
        ) : !isReadOnly &&
          alertsOutcome &&
          !alertsOutcome.ok &&
          alertsOutcome.kind !== 'offline' &&
          (alertsOutcome.kind === 'mfa' ||
            alertsOutcome.kind === 'auth' ||
            alertsOutcome.kind === 'forbidden' ||
            !cachedAlerts) ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="danger">
              <Body tone="danger">
                {alertsOutcome.kind === 'mfa'
                  ? t('teamwork.error.mfa')
                  : alertsOutcome.kind === 'forbidden'
                    ? t('teamwork.error.forbidden')
                    : alertsOutcome.kind === 'auth'
                      ? t('teamwork.error.auth')
                      : t('teamwork.alerts.errorGeneric')}
              </Body>
              {mfaFeedback ? <Body tone="warning">{mfaFeedback}</Body> : null}
              <View style={styles.actionsRow}>
                {alertsOutcome.kind === 'mfa' ? (
                  <PrimaryButton
                    label={verifyingMfa ? t('stepUp.verifying') : t('stepUp.verifyButton')}
                    busy={verifyingMfa}
                    onPress={() => void handleVerifyMfa()}
                  />
                ) : (
                  <PrimaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void alertsQuery.refetch()}
                  />
                )}
                {canSwitchOrg ? (
                  <SecondaryButton label={t('account.switchOrg')} onPress={onSwitchOrg} />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (hydratingLocal || (!isReadOnly && alertsQuery.isPending)) && !cachedAlerts ? (
          <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
            <ActivityIndicator accessibilityLabel={t('teamwork.alerts.loading')} />
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.alerts.loading')}
            </Text>
          </View>
        ) : alertsOfflineOrReadOnly && !cachedAlerts ? (
          <View style={[styles.scrollContent, { flex: 1 }]}>
            <Banner tone="warn">
              <Body tone="warning">{t('teamwork.alerts.offlineNoCache')}</Body>
              <View style={styles.actionsRow}>
                {onOpenApprovals ? (
                  <PrimaryButton
                    label={t('teamwork.alerts.openApprovals')}
                    accessibilityLabel={t('teamwork.alerts.openApprovalsA11y')}
                    onPress={onOpenApprovals}
                  />
                ) : null}
                {!isReadOnly ? (
                  <SecondaryButton
                    label={t('teamwork.refresh')}
                    onPress={() => void alertsQuery.refetch()}
                  />
                ) : null}
              </View>
            </Banner>
          </View>
        ) : (
          <ProjectsAlertsView
            locale={locale}
            snapshot={cachedAlerts}
            isManagerScoped={isManagerScoped}
            refreshing={alertsQuery.isRefetching}
            isOfflineOrReadOnly={alertsOfflineOrReadOnly}
            errorBannerText={
              !isReadOnly &&
              alertsOutcome &&
              ((!alertsOutcome.ok && alertsOutcome.kind === 'generic') ||
                (alertsOutcome.ok && alertsOutcome.partial))
                ? t('teamwork.alerts.errorGeneric')
                : null
            }
            dailyBriefSlot={resolvedDailyBriefSlot}
            onRefresh={() => {
              if (!isReadOnly) {
                void alertsQuery.refetch();
              }
            }}
            onOpenApprovals={onOpenApprovals}
            onOpenMyWork={() => setSubTab('my-work')}
          />
        )
      ) : subTab === 'quick-capture' ? (
        <QuickCaptureSheet
          locale={locale}
          todayIso={todayIso}
          defaultKind={captureDefaultKind}
          items={queuedItems}
          canSaveOffline={Boolean(queueScope)}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          submitting={submittingCapture}
          syncingQueue={syncingQueue}
          feedback={captureFeedback}
          showCloseButton
          onClose={() => setSubTab('my-work')}
          onSubmit={handleQuickCaptureSubmit}
          onSyncNow={() => void runQueueFlush({ forceRetry: true, showFeedback: true })}
          onRetryItem={(itemId) => void handleRetryQueuedItem(itemId)}
          onRemoveItem={(itemId) => void handleRemoveQueuedItem(itemId)}
        />
      ) : (hydratingLocal || myWorkQuery.isPending) && !cachedSnapshot && queuedItems.length === 0 ? (
        <View style={[styles.scrollContent, { alignItems: 'center', paddingTop: 32 }]}>
          <ActivityIndicator accessibilityLabel={t('teamwork.loading')} />
          <Text style={[styles.meta, { color: palette.muted }]}>{t('teamwork.loading')}</Text>
        </View>
      ) : isOfflineOrReadOnly && !cachedSnapshot && queuedItems.length === 0 ? (
        <View style={[styles.scrollContent, { flex: 1 }]}>
          <Banner tone="warn">
            <Body tone="warning">{t('teamwork.error.offlineNoCache')}</Body>
            <View style={styles.actionsRow}>
              <PrimaryButton
                label={t('teamwork.empty.cta')}
                onPress={() => setSubTab('quick-capture')}
              />
              {!isReadOnly ? (
                <SecondaryButton
                  label={t('teamwork.refresh')}
                  onPress={() => void myWorkQuery.refetch()}
                />
              ) : null}
            </View>
          </Banner>
        </View>
      ) : (
        <MyWorkMobileView
          locale={locale}
          todayIso={todayIso}
          grouped={grouped}
          snapshot={cachedSnapshot}
          pendingSyncCount={queuedItems.length}
          syncingQueue={syncingQueue}
          refreshing={myWorkQuery.isRefetching}
          isOfflineOrReadOnly={isOfflineOrReadOnly}
          activeProjectFilterId={activeProjectFilterId}
          completingTodoId={completingTodoId}
          reschedulingTodoId={reschedulingTodoId}
          feedback={myWorkFeedback}
          dailyBriefSlot={resolvedDailyBriefSlot}
          onRefresh={() => {
            setTodayIso(todayIsoInTimeZone(timeZone));
            if (!isReadOnly) {
              void myWorkQuery.refetch();
              if (queuedItems.length > 0) {
                void runQueueFlush({ forceRetry: true, showFeedback: false });
              }
            }
          }}
          onSyncNow={() => void runQueueFlush({ forceRetry: true, showFeedback: true })}
          onOpenQuickCapture={() => {
            setCaptureDefaultKind('todo');
            setSubTab('quick-capture');
          }}
          onClearProjectFilter={() => setActiveProjectFilterId(null)}
          onCompleteTodo={(todo) => void handleCompleteTodo(todo)}
          onRescheduleTodo={(todo, dueOn) => void handleRescheduleTodo(todo, dueOn)}
        />
      )}
    </View>
  );
}
