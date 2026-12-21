// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Recurring Series Follow-Through card & Series Picker modal (issue #9709, #11341, Refs #4889, Slice 3r):
// displays current recurring series status, carried-over open items from the previous meeting in the
// series (`meetings.series.openItems`), tap-to-open source meeting, recorder 1-tap carry into rough notes,
// and a client-side Series Picker backed by `meetings.list({ limit: 100 })` + `meetings.series.set`.
// 100% deterministic (zero AI calls).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  appendContextHistoryItemToNotes,
  loadEligibleSeriesPreviousMeetings,
  loadMeetingSeriesOpenItems,
  setMeetingSeries,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canAppendContextHistoryToNotes,
  canManageMeetingSeries,
  canViewMeetingSeries,
  contextHistoryTaskStatusLabelKey,
  filterEligibleSeriesPreviousMeetings,
  formatContextHistoryNoteLine,
  formatMeetingDateTime,
  formatSeriesOpenItemDueLabel,
  invalidateMeetingQueriesAfterSeriesSet,
  resolveContextHistoryAssignee,
  safeMeetingErrorKey,
  SERIES_ITEMS_MAX,
  SERIES_PICKER_LIST_LIMIT,
  type MeetingListItem,
  type MeetingNotes,
  type MeetingSeriesOpenItems,
  type OrgMemberSummary,
} from './model.ts';

interface SeriesFollowThroughCardProps {
  meetingId: string;
  startedAt: string | null;
  createdAt: string;
  recorderUserId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isRecorder: boolean;
  orgMembers: readonly OrgMemberSummary[];
  isReadOnly: boolean;
  accessRevoked: boolean;
  hasLiveDetail: boolean;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

type InlineFeedback = {
  tone: 'info' | 'danger';
  text: string;
};

/**
 * Strict fail-closed user binding check (#11341): requires a non-empty trimmed `userId`
 * and an exact match `bound === userId` (never `bound === null`).
 */
export function isStrictlyBoundSeriesUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof userId !== 'string' || typeof bound !== 'string') {
    return false;
  }
  return userId.trim().length > 0 && bound === userId;
}

/**
 * Validates and ceils positive finite `retryAfterSeconds` values (#11341).
 */
export function clampRetryAfterSeconds(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.ceil(value);
}

export function formatSeriesOutcomeError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  const retryAfterSeconds = clampRetryAfterSeconds(outcome.retryAfterSeconds);
  if (outcome.reason === 'rate-limited' && retryAfterSeconds !== null) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(retryAfterSeconds),
    });
  }
  if (outcome.reason === 'stale' || outcome.reason === 'notes-stale') {
    return t('meetings.detail.notes.error.stale');
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function SeriesFollowThroughCard(props: SeriesFollowThroughCardProps) {
  const {
    meetingId,
    startedAt,
    createdAt,
    recorderUserId,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isRecorder,
    orgMembers,
    isReadOnly,
    accessRevoked,
    hasLiveDetail,
    onOpenMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerLoadError, setPickerLoadError] = useState<string | null>(null);
  const [pickerSaveError, setPickerSaveError] = useState<string | null>(null);
  const [pickerCandidates, setPickerCandidates] = useState<MeetingListItem[]>([]);
  const [pickerTruncated, setPickerTruncated] = useState(false);
  const [selectedPreviousId, setSelectedPreviousId] = useState<string | null>(null);
  const [savingSeries, setSavingSeries] = useState(false);
  const [seriesFeedback, setSeriesFeedback] = useState<InlineFeedback | null>(null);
  const [appendingKey, setAppendingKey] = useState<string | null>(null);
  const [retryingSeries, setRetryingSeries] = useState(false);
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});
  const [itemFeedback, setItemFeedback] = useState<Record<string, InlineFeedback>>({});
  const [, setSessionBindRevision] = useState(0);

  const canView = canViewMeetingSeries({ role });
  const canManage = canManageMeetingSeries({
    role,
    isRecorder,
    isReadOnly,
    accessRevoked,
  });
  const canAppend =
    !accessRevoked &&
    canAppendContextHistoryToNotes({ isRecorder, role, isReadOnly, accessRevoked });

  const seriesQueryKey = useMemo(
    () => ['meetings', 'series-open-items', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const retryingRef = useRef(false);
  const pickerLoadingRef = useRef(false);
  const actionSeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const pickerRequestRef = useRef(0);
  const pickerOpenRef = useRef(false);
  const canViewRef = useRef(canView);
  const canManageRef = useRef(canManage);
  const canAppendRef = useRef(canAppend);
  const isReadOnlyRef = useRef(isReadOnly);
  const accessRevokedRef = useRef(accessRevoked);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  const prevScopeRef = useRef<{
    scope: string;
    serverUrl: string;
    orgSlug: string;
    userId: string;
    queryKey: readonly unknown[];
  }>({
    scope: currentScope,
    serverUrl,
    orgSlug,
    userId: userId ?? '',
    queryKey: seriesQueryKey,
  });

  function purgeSeriesQuery(targetKey: readonly unknown[] = seriesQueryKey) {
    if (typeof qc.cancelQueries === 'function') {
      try {
        void Promise.resolve(qc.cancelQueries({ queryKey: targetKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    try {
      qc.removeQueries({ queryKey: targetKey, exact: true });
    } catch {
      // Never block teardown or revocation on query cache purge failures.
    }
  }

  function setPickerOpenState(next: boolean) {
    pickerOpenRef.current = next;
    setPickerOpen(next);
  }

  function resetPrivateState() {
    actionSeqRef.current += 1;
    retrySeqRef.current += 1;
    pickerRequestRef.current += 1;
    actingRef.current = false;
    retryingRef.current = false;
    pickerLoadingRef.current = false;
    pickerOpenRef.current = false;
    if (!mountedRef.current) return;
    setPickerOpen(false);
    setPickerSearch('');
    setPickerLoading(false);
    setPickerLoadError(null);
    setPickerSaveError(null);
    setPickerCandidates((prev) => (prev.length === 0 ? prev : []));
    setPickerTruncated(false);
    setSelectedPreviousId(null);
    setSavingSeries(false);
    setSeriesFeedback(null);
    setAppendingKey(null);
    setRetryingSeries(false);
    setAddedKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setItemFeedback((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionSeqRef.current += 1;
      retrySeqRef.current += 1;
      pickerRequestRef.current += 1;
      actingRef.current = false;
      retryingRef.current = false;
      pickerLoadingRef.current = false;
      pickerOpenRef.current = false;
    };
  }, []);

  useEffect(() => {
    canViewRef.current = canView;
    canManageRef.current = canManage;
    canAppendRef.current = canAppend;
    isReadOnlyRef.current = isReadOnly;
  }, [canView, canManage, canAppend, isReadOnly]);

  useEffect(() => {
    accessRevokedRef.current = accessRevoked;
    if (accessRevoked) {
      resetPrivateState();
      purgeSeriesQuery();
    }
  }, [accessRevoked, qc, seriesQueryKey]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      const tenantOrUserChanged =
        prev.serverUrl !== serverUrl ||
        prev.orgSlug !== orgSlug ||
        prev.userId !== (userId ?? '');
      if (tenantOrUserChanged) {
        purgeSeriesQuery(prev.queryKey);
      }
      prevScopeRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId: userId ?? '',
        queryKey: seriesQueryKey,
      };
    }
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetPrivateState();
  }, [currentScope, serverUrl, orgSlug, userId, qc, seriesQueryKey]);

  function isCurrentTenantSessionActive(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundSeriesUser(bound, userId)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isCurrentTenantSessionActive();
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      !accessRevokedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasStrictlyBound = isCurrentTenantSessionActive();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundSeriesUser(bound, userId);
      const nowStrictlyBound =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundSeriesUser(bound, userId);
      if (!stillValid) {
        resetPrivateState();
        purgeSeriesQuery();
      }
      if (mountedRef.current && wasStrictlyBound !== nowStrictlyBound) {
        wasStrictlyBound = nowStrictlyBound;
        setSessionBindRevision((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId, qc, seriesQueryKey]);

  useEffect(() => {
    if (!canManage) {
      pickerRequestRef.current += 1;
      pickerLoadingRef.current = false;
      setPickerOpenState(false);
      setPickerLoading(false);
    }
  }, [canManage]);

  const hasActiveBoundSession = isCurrentTenantSessionActive();

  // `meetings.series.openItems` is an audited sensitive read: disable focus refetch.
  const seriesQuery = useQuery<MeetingSeriesOpenItems, QueryReasonError>({
    queryKey: seriesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !canViewRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }

      let outcome: Awaited<ReturnType<typeof loadMeetingSeriesOpenItems>>;
      try {
        outcome = await loadMeetingSeriesOpenItems(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                canViewRef.current &&
                !isReadOnlyRef.current &&
                isSameTenantEpoch(activeScope, startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          { meetingId, role },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !canViewRef.current ||
          isReadOnlyRef.current ||
          !isSameTenantEpoch(activeScope, startEpoch) ||
          (thrown instanceof Error && thrown.name === 'AbortError')
        ) {
          throw new Error('stale-session');
        }
        throw Object.assign(new Error('refused'), {
          reason: 'refused' as const,
          retryAfterSeconds: null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }

      if (
        signal.aborted ||
        !canViewRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && !accessRevoked && hasLiveDetail && hasActiveBoundSession,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = seriesQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.message === 'stale-session') {
      return;
    }
    if (err.scope !== undefined && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      scopeRef.current !== currentScope ||
      !isSameTenantSessionEpoch(errEpoch)
    ) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        purgeSeriesQuery();
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        purgeSeriesQuery();
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    seriesQuery.error,
    isReadOnly,
    accessRevoked,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    qc,
    seriesQueryKey,
  ]);

  const filteredCandidates = useMemo(
    () =>
      filterEligibleSeriesPreviousMeetings({
        meetings: pickerCandidates,
        currentMeetingId: meetingId,
        currentStartedAt: startedAt,
        currentCreatedAt: createdAt,
        recorderUserId,
        searchQuery: pickerSearch,
      }),
    [pickerCandidates, meetingId, startedAt, createdAt, recorderUserId, pickerSearch],
  );

  async function handleRetrySeries() {
    if (
      retryingRef.current ||
      seriesQuery.isFetching ||
      !canViewRef.current ||
      isReadOnlyRef.current ||
      !mountedRef.current ||
      typeof seriesQuery.refetch !== 'function'
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const seq = ++retrySeqRef.current;
    retryingRef.current = true;
    setRetryingSeries(true);
    try {
      await seriesQuery.refetch();
    } catch {
      // React Query captures refetch failures; keep the retry control recoverable.
    } finally {
      if (retrySeqRef.current === seq && scopeRef.current === activeScope) {
        retryingRef.current = false;
        if (mountedRef.current) {
          setRetryingSeries(false);
        }
      }
    }
  }

  function handleOpenPreviousMeeting(targetMeetingId: string, startEpoch: number) {
    if (
      !onOpenMeeting ||
      actingRef.current ||
      savingSeries ||
      appendingKey !== null ||
      !mountedRef.current ||
      !canViewRef.current ||
      isReadOnlyRef.current ||
      !isSameTenantEpoch(currentScope, startEpoch)
    ) {
      return;
    }
    onOpenMeeting(targetMeetingId);
  }

  async function loadPickerOptions() {
    if (
      !canManage ||
      !canManageRef.current ||
      pickerLoadingRef.current ||
      !mountedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++pickerRequestRef.current;
    pickerLoadingRef.current = true;
    setPickerLoading(true);
    setPickerLoadError(null);
    setPickerSaveError(null);

    try {
      const outcome = await loadEligibleSeriesPreviousMeetings(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              pickerRequestRef.current === seq &&
              canManageRef.current &&
              !isReadOnlyRef.current &&
              isSameTenantEpoch(activeScope, startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          currentMeetingId: meetingId,
          currentStartedAt: startedAt,
          currentCreatedAt: createdAt,
          recorderUserId,
          role,
          isRecorder,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch) || pickerRequestRef.current !== seq) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          setPickerOpenState(false);
          purgeSeriesQuery();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          setPickerOpenState(false);
          purgeSeriesQuery();
          onMeetingNotFoundRef.current();
          return;
        }
        setPickerLoadError(formatSeriesOutcomeError(outcome));
        return;
      }

      setPickerCandidates(outcome.value.items);
      setPickerTruncated(outcome.value.truncated);
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && pickerRequestRef.current === seq) {
        setPickerLoadError(t('meetings.detail.series.loadError'));
      }
    } finally {
      if (pickerRequestRef.current === seq && scopeRef.current === activeScope) {
        pickerLoadingRef.current = false;
        if (mountedRef.current) {
          setPickerLoading(false);
        }
      }
    }
  }

  function handleOpenPicker() {
    if (
      !canManage ||
      !canManageRef.current ||
      isReadOnlyRef.current ||
      actingRef.current ||
      pickerOpenRef.current ||
      pickerLoadingRef.current ||
      savingSeries ||
      appendingKey !== null ||
      !mountedRef.current ||
      !isSameTenantEpoch(currentScope, meetingsCache.epoch())
    ) {
      return;
    }
    setSeriesFeedback(null);
    setPickerSearch('');
    setSelectedPreviousId(seriesQuery.data?.previous?.meetingId ?? null);
    setPickerLoadError(null);
    setPickerSaveError(null);
    setPickerOpenState(true);
    void loadPickerOptions();
  }

  function handleClosePicker() {
    if (savingSeries) return;
    pickerRequestRef.current += 1;
    pickerLoadingRef.current = false;
    setPickerOpenState(false);
    setPickerLoading(false);
    setPickerLoadError(null);
    setPickerSaveError(null);
  }

  async function handleApplySeries(previousMeetingId: string | null) {
    if (
      !canManage ||
      !canManageRef.current ||
      isReadOnlyRef.current ||
      actingRef.current ||
      !mountedRef.current
    ) {
      return;
    }
    const currentData = seriesQuery.data;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++actionSeqRef.current;
    actingRef.current = true;
    setSavingSeries(true);
    setPickerSaveError(null);
    setSeriesFeedback(null);

    try {
      const outcome = await setMeetingSeries(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              actionSeqRef.current === seq &&
              !isReadOnlyRef.current &&
              isSameTenantEpoch(activeScope, startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          previousMeetingId,
          currentInSeries: currentData?.inSeries === true,
          currentPreviousMeetingId: currentData?.previous?.meetingId ?? null,
          role,
          isRecorder,
        },
      );

      if (!outcome.ok) {
        const isTerminalScopeFailure =
          outcome.reason === 'module-disabled' ||
          outcome.reason === 'auth' ||
          outcome.reason === 'not-found';
        // If switching failed after step 1 unlinked, refresh series query so UI stays honest.
        if (
          !isTerminalScopeFailure &&
          previousMeetingId !== null &&
          currentData?.inSeries === true &&
          !accessRevokedRef.current &&
          isSameTenantSessionEpoch(startEpoch)
        ) {
          void invalidateMeetingQueriesAfterSeriesSet(qc, {
            serverUrl,
            orgSlug,
            userId,
            meetingId,
          }).catch(() => undefined);
        }
        if (actionSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          setPickerOpenState(false);
          purgeSeriesQuery();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          setPickerOpenState(false);
          purgeSeriesQuery();
          onMeetingNotFoundRef.current();
          return;
        }
        const message = formatSeriesOutcomeError(outcome);
        if (pickerOpenRef.current) {
          setPickerSaveError(message);
        } else {
          setSeriesFeedback({ tone: 'danger', text: message });
        }
        return;
      }

      if (!accessRevokedRef.current && isSameTenantSessionEpoch(startEpoch)) {
        await invalidateMeetingQueriesAfterSeriesSet(qc, {
          serverUrl,
          orgSlug,
          userId,
          meetingId,
        }).catch(() => undefined);
      }

      if (actionSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch)) {
        setPickerOpenState(false);
        setPickerLoadError(null);
        setPickerSaveError(null);
        setSeriesFeedback({
          tone: 'info',
          text:
            previousMeetingId === null
              ? t('meetings.detail.series.unlinkedSuccess')
              : t('meetings.detail.series.linkedSuccess'),
        });
      }
    } catch {
      if (actionSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch)) {
        const message = formatSeriesOutcomeError({ reason: 'refused' });
        if (pickerOpenRef.current) {
          setPickerSaveError(message);
        } else {
          setSeriesFeedback({ tone: 'danger', text: message });
        }
      }
    } finally {
      if (actionSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSavingSeries(false);
        }
      }
    }
  }

  async function handleCarryToNotes(itemKey: string, line: string) {
    if (
      !canAppend ||
      !canAppendRef.current ||
      isReadOnlyRef.current ||
      actingRef.current ||
      !mountedRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++actionSeqRef.current;
    actingRef.current = true;
    setAppendingKey(itemKey);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });

    try {
      const outcome = await appendContextHistoryItemToNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              actionSeqRef.current === seq &&
              !isReadOnlyRef.current &&
              isSameTenantEpoch(activeScope, startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          line,
          isRecorder,
          role,
        },
      );

      if (!outcome.ok) {
        if (actionSeqRef.current !== seq || !isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeSeriesQuery();
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeSeriesQuery();
          onMeetingNotFoundRef.current();
          return;
        }
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: { tone: 'danger', text: formatSeriesOutcomeError(outcome) },
        }));
        return;
      }

      if (
        !accessRevokedRef.current &&
        scopeRef.current === activeScope &&
        isSameTenantSessionEpoch(startEpoch)
      ) {
        qc.setQueryData<MeetingNotes>(notesQueryKey, {
          meetingId: outcome.value.meetingId,
          body: outcome.value.body,
          updatedAt: outcome.value.updatedAt,
        });
        void qc.invalidateQueries({ queryKey: notesQueryKey, exact: true }).catch(() => undefined);
      }

      if (actionSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch)) {
        setAddedKeys((prev) => ({ ...prev, [itemKey]: true }));
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: {
            tone: 'info',
            text: outcome.value.alreadyPresent
              ? t('meetings.detail.contextHistory.alreadyInNotes')
              : t('meetings.detail.contextHistory.addedToNotes'),
          },
        }));
      }
    } catch {
      if (actionSeqRef.current === seq && isSameTenantEpoch(activeScope, startEpoch)) {
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: { tone: 'danger', text: formatSeriesOutcomeError({ reason: 'refused' }) },
        }));
      }
    } finally {
      if (actionSeqRef.current === seq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAppendingKey(null);
        }
      }
    }
  }

  if (!canView || isReadOnly || accessRevoked || !hasLiveDetail) {
    return null;
  }

  const data = seriesQuery.data ?? null;
  const errorReason = seriesQuery.error?.reason ?? null;
  const isStaleSessionError =
    seriesQuery.isError && seriesQuery.error?.message === 'stale-session';

  // For non-recorders, hide completely when standalone or when no readable previous meeting exists (no leak).
  if (!isRecorder) {
    if (seriesQuery.isPending || seriesQuery.isError || !data || !data.inSeries || !data.previous) {
      return null;
    }
  }

  const previous = data?.previous ?? null;
  const safePreviousTitle = previous ? sanitizeHermesDisplayLine(previous.title) : '';
  const previousDate = previous ? formatDateShort(previous.startedAt, locale) : '';
  const items = data?.items ?? [];
  const currentPreviousId = previous?.meetingId ?? null;
  const isUnchangedSelection =
    selectedPreviousId !== null &&
    currentPreviousId !== null &&
    selectedPreviousId.toLowerCase() === currentPreviousId.toLowerCase();
  const isRetryingSeries = retryingSeries || Boolean(seriesQuery.isFetching);
  const isMutationBusy = savingSeries || appendingKey !== null;
  const renderedEpoch = meetingsCache.epoch();

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.series.heading')}</SectionHeading>
        {data ? (
          <Badge
            label={
              data.inSeries
                ? t('meetings.detail.series.inSeriesBadge')
                : t('meetings.detail.series.standaloneBadge')
            }
            tone={data.inSeries ? 'info' : 'warn'}
          />
        ) : null}
      </View>

      {seriesQuery.isPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.series.loading')} />
          <Body tone="muted">{t('meetings.detail.series.loading')}</Body>
        </View>
      ) : seriesQuery.isError && !isStaleSessionError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {errorReason
                  ? formatSeriesOutcomeError({
                      reason: errorReason,
                      retryAfterSeconds: seriesQuery.error?.retryAfterSeconds,
                    })
                  : t('meetings.detail.series.loadError')}
              </Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.detail.series.retry')}
              busy={isRetryingSeries}
              disabled={isRetryingSeries}
              onPress={() => void handleRetrySeries()}
            />
          </View>
        </View>
      ) : data ? (
        <View style={{ gap: 10 }}>
          {seriesFeedback ? (
            <View
              accessibilityRole={seriesFeedback.tone === 'danger' ? 'alert' : undefined}
              accessibilityLiveRegion="polite"
            >
              <Banner tone={seriesFeedback.tone}>
                <Body tone={seriesFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                  {seriesFeedback.text}
                </Body>
              </Banner>
            </View>
          ) : null}

          {!data.inSeries ? (
            <Body tone="muted">{t('meetings.detail.series.standaloneHint')}</Body>
          ) : previous ? (
            <View style={{ gap: 10 }}>
              <View style={{ gap: 4 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.series.previousHeading')}
                </Text>
                {onOpenMeeting ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.series.openPreviousA11y', {
                      title: safePreviousTitle,
                    })}
                    accessibilityState={{ disabled: isMutationBusy }}
                    disabled={isMutationBusy}
                    onPress={() => handleOpenPreviousMeeting(previous.meetingId, renderedEpoch)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      justifyContent: 'center',
                      alignSelf: 'flex-start',
                      paddingVertical: 4,
                      opacity: isMutationBusy ? 0.6 : 1,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.primary }]}>
                      {previousDate
                        ? t('meetings.detail.series.previousMeta', {
                            title: safePreviousTitle,
                            date: previousDate,
                          })
                        : t('meetings.detail.series.previousMetaNoDate', {
                            title: safePreviousTitle,
                          })}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.cardTitle, { color: palette.text }]}>
                    {previousDate
                      ? t('meetings.detail.series.previousMeta', {
                          title: safePreviousTitle,
                          date: previousDate,
                        })
                      : t('meetings.detail.series.previousMetaNoDate', {
                          title: safePreviousTitle,
                        })}
                  </Text>
                )}
              </View>

              {items.length === 0 ? (
                <Body tone="muted">{t('meetings.detail.series.emptyOpenItems')}</Body>
              ) : (
                <View style={{ gap: 10 }}>
                  {items.map((item) => {
                    const itemKey = `series:${previous.meetingId}:${item.id}`;
                    const safeItemTitle = sanitizeHermesDisplayLine(item.title);
                    const safeWho = sanitizeHermesDisplayLine(
                      resolveContextHistoryAssignee(item, orgMembers),
                    );
                    const dueLabel = sanitizeHermesDisplayLine(
                      formatSeriesOpenItemDueLabel(item, locale),
                    );
                    const statusKey = item.taskStatus
                      ? contextHistoryTaskStatusLabelKey(item.taskStatus)
                      : null;
                    const noteLine = formatContextHistoryNoteLine(safeItemTitle, safeWho);
                    const isAdded = addedKeys[itemKey] === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = itemFeedback[itemKey] ?? null;

                    return (
                      <View
                        key={itemKey}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 12,
                          gap: 8,
                          backgroundColor: palette.background,
                        }}
                      >
                        {onOpenMeeting ? (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('meetings.detail.series.openSourceItemA11y', {
                              title: safePreviousTitle,
                              item: safeItemTitle,
                            })}
                            accessibilityState={{ disabled: isMutationBusy }}
                            disabled={isMutationBusy}
                            onPress={() => handleOpenPreviousMeeting(previous.meetingId, renderedEpoch)}
                            style={{
                              minHeight: 48,
                              minWidth: 48,
                              justifyContent: 'center',
                              gap: 6,
                              opacity: isMutationBusy ? 0.6 : 1,
                            }}
                          >
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {safeItemTitle}
                            </Text>
                            <View style={styles.actionsRow}>
                              {safeWho ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {safeWho}
                                </Text>
                              ) : null}
                              {item.taskHidden === true ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.taskHidden')}
                                  tone="info"
                                />
                              ) : item.assigned ? (
                                statusKey ? (
                                  <Badge label={t(statusKey)} tone="success" />
                                ) : null
                              ) : (
                                <Badge
                                  label={t('meetings.detail.contextHistory.unassigned')}
                                  tone="warn"
                                />
                              )}
                              {dueLabel ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.dueLabel', {
                                    date: dueLabel,
                                  })}
                                  tone="info"
                                />
                              ) : null}
                            </View>
                          </Pressable>
                        ) : (
                          <View style={{ gap: 6 }}>
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {safeItemTitle}
                            </Text>
                            <View style={styles.actionsRow}>
                              {safeWho ? (
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {safeWho}
                                </Text>
                              ) : null}
                              {item.taskHidden === true ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.taskHidden')}
                                  tone="info"
                                />
                              ) : item.assigned ? (
                                statusKey ? (
                                  <Badge label={t(statusKey)} tone="success" />
                                ) : null
                              ) : (
                                <Badge
                                  label={t('meetings.detail.contextHistory.unassigned')}
                                  tone="warn"
                                />
                              )}
                              {dueLabel ? (
                                <Badge
                                  label={t('meetings.detail.contextHistory.dueLabel', {
                                    date: dueLabel,
                                  })}
                                  tone="info"
                                />
                              ) : null}
                            </View>
                          </View>
                        )}

                        {canAppend && noteLine && !isAdded ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                isBusy
                                  ? t('meetings.detail.contextHistory.addingToNotes')
                                  : t('meetings.detail.contextHistory.addToNotes')
                              }
                              accessibilityLabel={t(
                                'meetings.detail.contextHistory.addOpenItemA11y',
                                { title: safeItemTitle },
                              )}
                              busy={isBusy}
                              disabled={appendingKey !== null || savingSeries}
                              onPress={() => void handleCarryToNotes(itemKey, noteLine)}
                            />
                          </View>
                        ) : null}

                        {fb ? (
                          <View
                            accessibilityRole={fb.tone === 'danger' ? 'alert' : undefined}
                            accessibilityLiveRegion="polite"
                          >
                            <Banner tone={fb.tone}>
                              <Body tone={fb.tone === 'danger' ? 'danger' : 'normal'}>
                                {fb.text}
                              </Body>
                            </Banner>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                  {data.cut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.series.cutNotice', { count: String(SERIES_ITEMS_MAX) })}
                    </Text>
                  ) : null}
                </View>
              )}
            </View>
          ) : (
            <Body tone="muted">{t('meetings.detail.series.noPreviousHint')}</Body>
          )}

          {canManage ? (
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={
                  data.inSeries
                    ? t('meetings.detail.series.changeButton')
                    : t('meetings.detail.series.linkButton')
                }
                disabled={savingSeries || appendingKey !== null}
                onPress={handleOpenPicker}
              />
              {data.inSeries ? (
                <SecondaryButton
                  label={
                    savingSeries
                      ? t('meetings.detail.series.unlinking')
                      : t('meetings.detail.series.unlinkButton')
                  }
                  busy={savingSeries && !pickerOpen}
                  disabled={savingSeries || appendingKey !== null}
                  onPress={() => void handleApplySeries(null)}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <Modal animationType="slide" visible={pickerOpen && canManage} onRequestClose={handleClosePicker}>
        <View
          style={[
            styles.scrollContainer,
            { backgroundColor: palette.background, paddingTop: 20 },
          ]}
        >
          <ScrollView
            contentContainerStyle={styles.scrollContent}
            keyboardShouldPersistTaps="handled"
          >
            <View style={styles.row}>
              <Title>{t('meetings.detail.series.pickerTitle')}</Title>
              <LinkButton
                label={t('meetings.detail.series.pickerClose')}
                disabled={savingSeries}
                onPress={handleClosePicker}
              />
            </View>

            <Body tone="muted">{t('meetings.detail.series.pickerSubtitle')}</Body>

            <TextInput
              accessibilityLabel={t('meetings.detail.series.pickerSearchLabel')}
              value={pickerSearch}
              onChangeText={setPickerSearch}
              placeholder={t('meetings.detail.series.pickerSearchPlaceholder')}
              placeholderTextColor={palette.muted}
              autoCapitalize="none"
              autoCorrect={false}
              editable={!savingSeries}
              style={[
                styles.input,
                {
                  borderColor: palette.border,
                  color: palette.text,
                  backgroundColor: palette.surface,
                },
              ]}
            />

            {pickerSaveError ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger">
                  <Body tone="danger">{pickerSaveError}</Body>
                </Banner>
              </View>
            ) : null}

            {pickerLoading ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <ActivityIndicator accessibilityLabel={t('meetings.detail.series.pickerLoading')} />
                <Body tone="muted">{t('meetings.detail.series.pickerLoading')}</Body>
              </View>
            ) : pickerLoadError ? (
              <View style={{ gap: 8 }}>
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">{pickerLoadError}</Body>
                  </Banner>
                </View>
                <View style={{ alignSelf: 'flex-start' }}>
                  <SecondaryButton
                    label={t('meetings.detail.series.retry')}
                    busy={pickerLoading}
                    disabled={savingSeries || pickerLoading}
                    onPress={() => {
                      if (savingSeries || pickerLoading || pickerLoadingRef.current) return;
                      void loadPickerOptions();
                    }}
                  />
                </View>
              </View>
            ) : pickerCandidates.length === 0 ? (
              <Body tone="muted">{t('meetings.detail.series.pickerEmpty')}</Body>
            ) : filteredCandidates.length === 0 ? (
              <Body tone="muted">{t('meetings.detail.series.pickerNoMatches')}</Body>
            ) : (
              <View style={{ gap: 8 }}>
                {filteredCandidates.map((candidate) => {
                  const isSelected =
                    selectedPreviousId !== null &&
                    selectedPreviousId.toLowerCase() === candidate.id.toLowerCase();
                  const isCurrent =
                    currentPreviousId !== null &&
                    currentPreviousId.toLowerCase() === candidate.id.toLowerCase();
                  const safeCandidateTitle = sanitizeHermesDisplayLine(candidate.title);
                  const dateText = formatMeetingDateTime(candidate, locale);

                  return (
                    <Pressable
                      key={candidate.id}
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.series.pickerSelectA11y', {
                        title: safeCandidateTitle,
                      })}
                      accessibilityState={{ selected: isSelected, disabled: savingSeries }}
                      disabled={savingSeries}
                      onPress={() => {
                        setSelectedPreviousId(candidate.id);
                        setPickerSaveError(null);
                      }}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: isSelected ? 2 : 1,
                        borderColor: isSelected ? palette.primary : palette.border,
                        backgroundColor: palette.surface,
                        padding: 12,
                        gap: 4,
                        opacity: savingSeries ? 0.6 : 1,
                      }}
                    >
                      <View style={styles.row}>
                        <Text
                          style={[
                            styles.body,
                            {
                              color: isSelected ? palette.primary : palette.text,
                              fontWeight: '600',
                              flex: 1,
                            },
                          ]}
                        >
                          {safeCandidateTitle}
                        </Text>
                        {isCurrent ? (
                          <Badge
                            label={t('meetings.detail.series.pickerCurrentBadge')}
                            tone="info"
                          />
                        ) : null}
                      </View>
                      {dateText ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>{dateText}</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
                {pickerTruncated ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.detail.series.pickerTruncated', {
                      count: String(SERIES_PICKER_LIST_LIMIT),
                    })}
                  </Text>
                ) : null}
              </View>
            )}

            <View style={styles.actionsRow}>
              <PrimaryButton
                label={
                  savingSeries
                    ? t('meetings.detail.series.pickerSaving')
                    : t('meetings.detail.series.pickerApply')
                }
                busy={savingSeries}
                disabled={savingSeries || selectedPreviousId === null || isUnchangedSelection}
                onPress={() => {
                  if (selectedPreviousId !== null) {
                    void handleApplySeries(selectedPreviousId);
                  }
                }}
              />
              {data?.inSeries ? (
                <SecondaryButton
                  label={t('meetings.detail.series.unlinkButton')}
                  disabled={savingSeries}
                  onPress={() => void handleApplySeries(null)}
                />
              ) : null}
              <SecondaryButton
                label={t('meetings.detail.series.pickerClose')}
                disabled={savingSeries}
                onPress={handleClosePicker}
              />
            </View>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}
