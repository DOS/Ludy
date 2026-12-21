// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting chapters card ("Mục lục cuộc họp"): published/draft chapter list with audio + transcript
// jump, recorder-only manual editor (add/edit/delete/reorder with basedOn optimistic locking), Vy auto-chapters
// tainted preview requiring explicit human tap to copy, and AI draft review confirmation (issue #9658, Refs #4889,
// hardened #11278).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  copyMeetingVyChaptersToDraft,
  loadMeetingChapters,
  loadMeetingChaptersStatus,
  reviewMeetingDraft,
  runMeetingChaptersWithVy,
  saveMeetingChapters,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildChapterAnchorOptions,
  buildChaptersSavePayload,
  canEditMeetingChapters,
  canRunVyChapters,
  canViewMeetingChapters,
  CHAPTER_SECOND_MAX,
  CHAPTER_TITLE_MAX,
  CHAPTERS_MAX,
  chaptersToDraftRows,
  formatTranscriptClock,
  mapVyChaptersErrorCode,
  mapVySummaryStatusReasonKey,
  reorderChapterDraftRows,
  safeMeetingErrorKey,
  selectVisibleMeetingChapters,
  type ChapterDraftRow,
  type MeetingChapter,
  type MeetingChapters,
  type MeetingChaptersStatus,
  type MeetingTranscriptSegment,
} from './model.ts';

export interface MeetingChaptersCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  aiEnabled: boolean;
  hasTranscript: boolean;
  transcriptSegments: readonly MeetingTranscriptSegment[];
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onJumpToChapter: (startSeconds: number) => void;
  onChaptersMutated?: () => Promise<unknown>;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  scope?: string;
  epoch?: number;
  fromKernelError?: boolean;
};

const ANCHOR_PAGE_SIZE = 40;
const BIND_WAIT_INTERVAL_MS = 250;
const BIND_WAIT_ATTEMPTS = 40;

/**
 * Fail-closed user binding check: requires a non-null, non-empty userId and an
 * exact match against session.boundUserId() (#11278).
 */
export function isStrictlyBoundChapterUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    typeof bound === 'string' &&
    bound.trim().length > 0 &&
    bound === userId
  );
}

/**
 * Checks that the live session is active, writable, on the exact expected server/org,
 * and strictly bound to the non-null expected userId (#11278).
 */
export function matchesBoundChapterSession(
  cur: ReturnType<typeof session.state>,
  bound: string | null | undefined,
  expected: { serverUrl: string; orgSlug: string; userId: string | null },
): boolean {
  return (
    cur.status === 'active' &&
    !cur.readOnly &&
    expected.serverUrl.trim().length > 0 &&
    expected.orgSlug.trim().length > 0 &&
    cur.serverUrl === expected.serverUrl &&
    cur.orgSlug === expected.orgSlug &&
    isStrictlyBoundChapterUser(bound, expected.userId)
  );
}

/**
 * Identifies the internal `stale-session` sentinel thrown on tenant/epoch/binding mismatch
 * or abort so transient switch states never flash a load-error banner (#11278).
 */
export function isStaleSessionError(
  error: Pick<QueryReasonError, 'message' | 'reason'> | null | undefined,
): boolean {
  return error?.message === 'stale-session' && error.reason === undefined;
}

/**
 * Validates and clamps a chapter jump timestamp to a finite non-negative second value
 * (`[0, CHAPTER_SECOND_MAX]`), returning `null` for non-finite or negative inputs (#11278).
 */
export function sanitizeChapterStartSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const normalized = value === 0 ? 0 : value;
  return Math.min(normalized, CHAPTER_SECOND_MAX);
}

export function MeetingChaptersCard(props: MeetingChaptersCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    aiEnabled,
    hasTranscript,
    transcriptSegments,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onJumpToChapter,
    onChaptersMutated,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [editing, setEditing] = useState(false);
  const [draftRows, setDraftRows] = useState<ChapterDraftRow[] | null>(null);
  const [editBasedOn, setEditBasedOn] = useState<string | undefined>(undefined);
  const [pickerRowKey, setPickerRowKey] = useState<string | null>(null);
  const [visibleAnchorLimit, setVisibleAnchorLimit] = useState(ANCHOR_PAGE_SIZE);
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [confirmingRead, setConfirmingRead] = useState(false);
  const [staleConflict, setStaleConflict] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);

  const [runningVy, setRunningVy] = useState(false);
  const [vyReadyRunId, setVyReadyRunId] = useState<string | null>(null);
  const [copyingVy, setCopyingVy] = useState(false);
  const [vyFeedback, setVyFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);
  const [retryingChapters, setRetryingChapters] = useState(false);
  const [retryingStatus, setRetryingStatus] = useState(false);
  const [, setSessionBindRevision] = useState(0);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const vyActingRef = useRef(false);
  const retryingChaptersRef = useRef(false);
  const retryingStatusRef = useRef(false);
  const actionSeqRef = useRef(0);
  const vyActionSeqRef = useRef(0);
  const retryChaptersSeqRef = useRef(0);
  const retryStatusSeqRef = useRef(0);
  const lastEpochRef = useRef(meetingsCache.epoch());
  const rowCounterRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  scopeRef.current = currentScope;
  const onChaptersMutatedRef = useRef(onChaptersMutated);
  onChaptersMutatedRef.current = onChaptersMutated;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  onMeetingNotFoundRef.current = onMeetingNotFound;
  const qcRef = useRef(qc);
  qcRef.current = qc;

  const chaptersQueryKey = useMemo(
    () => ['meetings', 'chapters', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const chaptersStatusQueryKey = useMemo(
    () => ['meetings', 'chapters-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  function matchesBoundSession(
    cur: ReturnType<typeof session.state>,
    bound: string | null,
  ): boolean {
    return matchesBoundChapterSession(cur, bound, { serverUrl, orgSlug, userId });
  }

  function purgeChapterCaches(
    chaptersKey: readonly unknown[] = chaptersQueryKey,
    statusKey: readonly unknown[] = chaptersStatusQueryKey,
  ) {
    const queryClient = qcRef.current;
    try {
      if (typeof queryClient.cancelQueries === 'function') {
        void Promise.resolve(
          queryClient.cancelQueries({ queryKey: chaptersKey, exact: true }),
        ).catch(() => undefined);
        void Promise.resolve(
          queryClient.cancelQueries({ queryKey: statusKey, exact: true }),
        ).catch(() => undefined);
      }
    } catch {
      // Never block teardown or revocation on synchronous cancel failures.
    }
    try {
      if (typeof queryClient.removeQueries === 'function') {
        queryClient.removeQueries({ queryKey: chaptersKey, exact: true });
        queryClient.removeQueries({ queryKey: statusKey, exact: true });
      }
    } catch {
      // Never block teardown or revocation on synchronous cache purge failures.
    }
  }

  function resetTransientState() {
    actionSeqRef.current += 1;
    vyActionSeqRef.current += 1;
    retryChaptersSeqRef.current += 1;
    retryStatusSeqRef.current += 1;
    actingRef.current = false;
    vyActingRef.current = false;
    retryingChaptersRef.current = false;
    retryingStatusRef.current = false;
    rowCounterRef.current = 0;
    if (!mountedRef.current) return;
    setEditing(false);
    setDraftRows(null);
    setEditBasedOn(undefined);
    setPickerRowKey(null);
    setVisibleAnchorLimit(ANCHOR_PAGE_SIZE);
    setSaving(false);
    setReloading(false);
    setConfirmingRead(false);
    setStaleConflict(false);
    setSaveFeedback(null);
    setRunningVy(false);
    setVyReadyRunId(null);
    setCopyingVy(false);
    setVyFeedback(null);
    setRetryingChapters(false);
    setRetryingStatus(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      vyActingRef.current = false;
      retryingChaptersRef.current = false;
      retryingStatusRef.current = false;
      actionSeqRef.current += 1;
      vyActionSeqRef.current += 1;
      retryChaptersSeqRef.current += 1;
      retryStatusSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    lastEpochRef.current = meetingsCache.epoch();
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetTransientState();
    return () => {
      purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
    };
  }, [currentScope, chaptersQueryKey, chaptersStatusQueryKey]);

  useEffect(() => {
    lastEpochRef.current = meetingsCache.epoch();
    let wasValid = matchesBoundSession(session.state(), session.boundUserId());
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== lastEpochRef.current;
      lastEpochRef.current = curEpoch;
      const nextBoundValid = matchesBoundSession(cur, bound);
      const stillValid = !epochChanged && nextBoundValid;
      if (!stillValid) {
        resetTransientState();
        purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
      }
      if (mountedRef.current && nextBoundValid !== wasValid) {
        setSessionBindRevision((n) => n + 1);
      }
      wasValid = nextBoundValid;
    });
  }, [serverUrl, orgSlug, userId, meetingId, chaptersQueryKey, chaptersStatusQueryKey]);

  useEffect(() => {
    if (!aiEnabled || isReadOnly) {
      // Bump vyActionSeqRef so any in-flight Vy run/copy drops its late result without aborting manual actions.
      vyActionSeqRef.current += 1;
      retryStatusSeqRef.current += 1;
      retryingStatusRef.current = false;
      if (vyActingRef.current) {
        vyActingRef.current = false;
        actingRef.current = false;
      }
      setVyReadyRunId(null);
      setVyFeedback(null);
      setRunningVy(false);
      setCopyingVy(false);
      setRetryingStatus(false);
      if (!aiEnabled) {
        const queryClient = qcRef.current;
        try {
          if (typeof queryClient.cancelQueries === 'function') {
            void Promise.resolve(
              queryClient.cancelQueries({ queryKey: chaptersStatusQueryKey, exact: true }),
            ).catch(() => undefined);
          }
        } catch {
          // Ignore cancel errors during AI-off cleanup.
        }
        try {
          if (typeof queryClient.removeQueries === 'function') {
            queryClient.removeQueries({ queryKey: chaptersStatusQueryKey, exact: true });
          }
        } catch {
          // Ignore cache purge errors during AI-off cleanup.
        }
      }
    }
    if (isReadOnly) {
      retryChaptersSeqRef.current += 1;
      retryingChaptersRef.current = false;
      setRetryingChapters(false);
    }
  }, [aiEnabled, isReadOnly, chaptersStatusQueryKey]);

  const canView = canViewMeetingChapters({ role });
  const canEdit = canEditMeetingChapters({ isRecorder, role, isReadOnly });
  const hasStrictUserBinding = isStrictlyBoundChapterUser(session.boundUserId(), userId);
  const awaitingBind =
    canView &&
    !isReadOnly &&
    hasLiveDetail &&
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    !hasStrictUserBinding;

  // session.bindUser() does not notify session.subscribe(); poll briefly while unbound on mount.
  useEffect(() => {
    if (!awaitingBind) return;
    const activeScope = currentScope;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (isStrictlyBoundChapterUser(session.boundUserId(), userId)) {
        setSessionBindRevision((n) => n + 1);
        return;
      }
      attempts += 1;
      if (attempts < BIND_WAIT_ATTEMPTS) {
        timer = setTimeout(check, BIND_WAIT_INTERVAL_MS);
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      if (timer !== null) clearTimeout(timer);
    };
  }, [awaitingBind, userId, currentScope]);

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return meetingsCache.epoch() === startEpoch && matchesBoundSession(cur, bound);
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function isSwitchedToOtherTenant(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      (cur.serverUrl !== serverUrl ||
        cur.orgSlug !== orgSlug ||
        !isStrictlyBoundChapterUser(bound, userId))
    );
  }

  function createQueryReasonError(
    outcome: {
      reason: MeetingActionFailureReason;
      retryAfterSeconds?: number | null | undefined;
    },
    meta: { scope: string; epoch: number; fromKernelError?: boolean },
  ): QueryReasonError {
    const err: QueryReasonError = new Error(outcome.reason);
    err.reason = outcome.reason;
    err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
    err.scope = meta.scope;
    err.epoch = meta.epoch;
    if (meta.fromKernelError) {
      err.fromKernelError = true;
    }
    return err;
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null | undefined;
  }): string {
    const waitSeconds =
      typeof outcome.retryAfterSeconds === 'number' &&
      Number.isFinite(outcome.retryAfterSeconds) &&
      outcome.retryAfterSeconds > 0
        ? Math.max(1, Math.ceil(outcome.retryAfterSeconds))
        : null;
    if (outcome.reason === 'summary-busy' && waitSeconds !== null) {
      return t('meetings.detail.vy.error.busyWait', {
        seconds: String(waitSeconds),
      });
    }
    if (outcome.reason === 'rate-limited' && waitSeconds !== null) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(waitSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  // `meetings.chapters.get` is an audited sensitive read: keep staleTime long and disable focus refetch.
  const chaptersQuery = useQuery<MeetingChapters, QueryReasonError>({
    queryKey: chaptersQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      let kernelErrorReportedForEpoch = false;
      const outcome = await loadMeetingChapters(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) return;
            kernelErrorReportedForEpoch = true;
            void session.reportKernelError(err);
          },
        },
        { meetingId, isRecorder, role },
      );

      if (signal.aborted || !mountedRef.current || scopeRef.current !== activeScope) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          (outcome.reason === 'auth' || outcome.reason === 'module-disabled') &&
          (isSameTenantSessionEpoch(startEpoch) || kernelErrorReportedForEpoch) &&
          !isSwitchedToOtherTenant()
        ) {
          throw createQueryReasonError(outcome, {
            scope: activeScope,
            epoch: meetingsCache.epoch(),
            fromKernelError: kernelErrorReportedForEpoch,
          });
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) {
          throw new Error('stale-session');
        }
        throw createQueryReasonError(outcome, {
          scope: activeScope,
          epoch: startEpoch,
        });
      }

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail && hasStrictUserBinding,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const chaptersStatusQuery = useQuery<MeetingChaptersStatus, QueryReasonError>({
    queryKey: chaptersStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }
      let kernelErrorReportedForEpoch = false;
      const outcome = await loadMeetingChaptersStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) return;
            kernelErrorReportedForEpoch = true;
            void session.reportKernelError(err);
          },
        },
        { meetingId, isRecorder, role, aiEnabled },
      );

      if (signal.aborted || !mountedRef.current || scopeRef.current !== activeScope) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          (outcome.reason === 'auth' || outcome.reason === 'module-disabled') &&
          (isSameTenantSessionEpoch(startEpoch) || kernelErrorReportedForEpoch) &&
          !isSwitchedToOtherTenant()
        ) {
          throw createQueryReasonError(outcome, {
            scope: activeScope,
            epoch: meetingsCache.epoch(),
            fromKernelError: kernelErrorReportedForEpoch,
          });
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) {
          throw new Error('stale-session');
        }
        throw createQueryReasonError(outcome, {
          scope: activeScope,
          epoch: startEpoch,
        });
      }

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
      }

      return outcome.value;
    },
    enabled: canEdit && aiEnabled && !isReadOnly && hasLiveDetail && hasStrictUserBinding,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const errors = [
      chaptersQuery.isError ? chaptersQuery.error : null,
      chaptersStatusQuery.isError ? chaptersStatusQuery.error : null,
    ];
    let matchedRevoked: QueryReasonError | null = null;
    let matchedNotFound: QueryReasonError | null = null;
    if (mountedRef.current && scopeRef.current === currentScope) {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const stillSameActiveTenant = matchesBoundSession(cur, bound);
      for (const err of errors) {
        if (!err || !err.reason) continue;
        const scopeMatches = err.scope === undefined || err.scope === currentScope;
        const epochMatches = err.epoch === undefined || err.epoch === curEpoch;
        if (!scopeMatches || !epochMatches) continue;
        if (
          !matchedRevoked &&
          (err.reason === 'module-disabled' || err.reason === 'auth') &&
          (stillSameActiveTenant || (err.fromKernelError === true && cur.status !== 'active'))
        ) {
          matchedRevoked = err;
        }
        if (!matchedNotFound && err.reason === 'not-found' && stillSameActiveTenant) {
          matchedNotFound = err;
        }
      }
    }
    if (matchedRevoked && matchedRevoked !== revokedErrRef.current) {
      revokedErrRef.current = matchedRevoked;
      purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
      onScopeRevokedRef.current();
    } else if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      notFoundErrRef.current = matchedNotFound;
      purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
      onMeetingNotFoundRef.current();
    } else if (!matchedNotFound) {
      notFoundErrRef.current = null;
    }
  }, [
    chaptersQuery.isError,
    chaptersQuery.error,
    chaptersStatusQuery.isError,
    chaptersStatusQuery.error,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    chaptersQueryKey,
    chaptersStatusQueryKey,
  ]);

  const visible = useMemo(
    () => selectVisibleMeetingChapters(chaptersQuery.data, { isRecorder, role }),
    [chaptersQuery.data, isRecorder, role],
  );

  const anchorOptions = useMemo(
    () => buildChapterAnchorOptions(transcriptSegments),
    [transcriptSegments],
  );
  const anchorSet = useMemo(
    () => new Set(anchorOptions.map((option) => option.second)),
    [anchorOptions],
  );

  if (!canView) {
    return null;
  }

  // Non-recorders see published chapters only; hide the entire card when there are none to show.
  if (!isRecorder) {
    if (isReadOnly || !hasLiveDetail || !hasStrictUserBinding) {
      return null;
    }
    if (chaptersQuery.isPending) {
      return null;
    }
    const errReason = chaptersQuery.error?.reason;
    if (
      isStaleSessionError(chaptersQuery.error) ||
      errReason === 'module-disabled' ||
      errReason === 'auth' ||
      errReason === 'not-found'
    ) {
      return null;
    }
    if (!chaptersQuery.isError && visible.published.length === 0) {
      return null;
    }
  }

  const chaptersHasVisibleError =
    chaptersQuery.isError && !isStaleSessionError(chaptersQuery.error);
  const statusHasVisibleError =
    chaptersStatusQuery.isError && !isStaleSessionError(chaptersStatusQuery.error);
  const anyBusy = saving || reloading || confirmingRead || runningVy || copyingVy;
  const actionsDisabled =
    isReadOnly || isDetailPending || !hasLiveDetail || chaptersQuery.isPending || chaptersQuery.isError;
  const chaptersStatus = chaptersStatusQuery.data ?? null;
  const vyStatusEnabled = chaptersStatus?.enabled === true;
  const canRunVy = canRunVyChapters({
    isRecorder,
    role,
    aiEnabled,
    statusEnabled: vyStatusEnabled,
    hasTranscript: hasTranscript || transcriptSegments.length > 0,
    isReadOnly: actionsDisabled,
  });

  const editorRows = draftRows ?? chaptersToDraftRows(visible.draft.length > 0 ? visible.draft : visible.published);
  const saveCheck = editing
    ? buildChaptersSavePayload({
        meetingId,
        rows: editorRows,
        basedOn: editBasedOn,
        validAnchors: anchorSet.size > 0 ? anchorSet : null,
      })
    : null;

  function handleOpenEditor() {
    if (!canEdit || actionsDisabled || anyBusy) return;
    const base = visible.draft.length > 0 ? visible.draft : visible.published;
    setDraftRows(chaptersToDraftRows(base));
    setEditBasedOn(visible.draftVersion);
    setPickerRowKey(null);
    setStaleConflict(false);
    setSaveFeedback(null);
    setEditing(true);
  }

  function handleCloseEditor() {
    if (saving || reloading) return;
    setEditing(false);
    setDraftRows(null);
    setEditBasedOn(undefined);
    setPickerRowKey(null);
    setStaleConflict(false);
    setSaveFeedback(null);
  }

  function handleAddRow() {
    if (!canEdit || anyBusy || editorRows.length >= CHAPTERS_MAX || anchorOptions.length === 0) return;
    const usedSeconds = new Set(
      editorRows
        .map((r) => r.startSeconds)
        .filter((s): s is number => typeof s === 'number'),
    );
    const nextAnchor = anchorOptions.find((a) => !usedSeconds.has(a.second)) ?? null;
    rowCounterRef.current += 1;
    const nextRow: ChapterDraftRow = {
      key: `new-chapter-${rowCounterRef.current}`,
      title: '',
      startSeconds: nextAnchor ? nextAnchor.second : null,
      tainted: false,
    };
    setDraftRows([...editorRows, nextRow]);
    setSaveFeedback(null);
  }

  function handleChangeRowTitle(key: string, nextTitle: string) {
    setDraftRows(editorRows.map((row) => (row.key === key ? { ...row, title: nextTitle } : row)));
    setSaveFeedback(null);
  }

  function handleSelectRowAnchor(key: string, second: number) {
    setDraftRows(
      editorRows.map((row) => (row.key === key ? { ...row, startSeconds: second } : row)),
    );
    setPickerRowKey(null);
    setSaveFeedback(null);
  }

  function handleMoveRow(index: number, direction: 'up' | 'down') {
    setDraftRows(reorderChapterDraftRows(editorRows, index, direction));
    setPickerRowKey(null);
    setSaveFeedback(null);
  }

  function handleRemoveRow(key: string) {
    setDraftRows(editorRows.filter((row) => row.key !== key));
    if (pickerRowKey === key) setPickerRowKey(null);
    setSaveFeedback(null);
  }

  async function handleSaveChapters() {
    if (!mountedRef.current || actingRef.current || anyBusy || actionsDisabled || !canEdit || staleConflict) {
      return;
    }
    const validation = buildChaptersSavePayload({
      meetingId,
      rows: editorRows,
      basedOn: editBasedOn,
      validAnchors: anchorSet.size > 0 ? anchorSet : null,
    });
    if (!validation.ok) {
      setSaveFeedback({ tone: 'danger', text: t(safeMeetingErrorKey(validation.reason)) });
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setSaving(true);
    setSaveFeedback(null);

    try {
      const outcome = await saveMeetingChapters(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
              return;
            }
            void session.reportKernelError(err);
          },
        },
        {
          meetingId,
          rows: editorRows,
          basedOn: editBasedOn,
          isRecorder,
          role,
          validAnchors: anchorSet.size > 0 ? anchorSet : null,
        },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onMeetingNotFoundRef.current();
          return;
        }
        if (outcome.reason === 'stale') {
          setStaleConflict(true);
          setSaveFeedback(null);
          return;
        }
        setSaveFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      await qc.invalidateQueries({ queryKey: chaptersQueryKey, exact: true });
      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      await onChaptersMutatedRef.current?.();
      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      setEditing(false);
      setDraftRows(null);
      setEditBasedOn(undefined);
      setPickerRowKey(null);
      setStaleConflict(false);
      setSaveFeedback({
        tone: 'info',
        text:
          outcome.value.chapters > 0
            ? t('meetings.detail.chapters.savedSuccess')
            : t('meetings.detail.chapters.clearedSuccess'),
      });
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    }
  }

  async function handleReloadLatestChapters() {
    if (!mountedRef.current || actingRef.current || anyBusy || isReadOnly || !hasLiveDetail) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionSeq = ++actionSeqRef.current;
    actingRef.current = true;
    setReloading(true);
    setSaveFeedback(null);

    try {
      const refreshed = await chaptersQuery.refetch();
      if (refreshed.isError) {
        const err = refreshed.error;
        const stillCurrent =
          actionSeqRef.current === actionSeq && isSameTenantEpoch(activeScope, startEpoch);
        if (!stillCurrent) {
          if (
            err &&
            (err.reason === 'module-disabled' || err.reason === 'auth') &&
            err.fromKernelError === true &&
            mountedRef.current &&
            scopeRef.current === activeScope &&
            err.scope === activeScope &&
            err.epoch === meetingsCache.epoch() &&
            !isSwitchedToOtherTenant()
          ) {
            const cur = session.state();
            if (!(cur.status === 'active' && cur.readOnly) && revokedErrRef.current !== err) {
              revokedErrRef.current = err;
              purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
              onScopeRevokedRef.current();
            }
          }
          return;
        }
        const scopeMatches = err?.scope === undefined || err.scope === activeScope;
        const epochMatches = err?.epoch === undefined || err.epoch === meetingsCache.epoch();
        if (err?.reason === 'module-disabled' || err?.reason === 'auth') {
          if (scopeMatches && epochMatches && revokedErrRef.current !== err) {
            revokedErrRef.current = err;
            purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
            onScopeRevokedRef.current();
          }
          return;
        }
        if (err?.reason === 'not-found') {
          if (scopeMatches && epochMatches && notFoundErrRef.current !== err) {
            notFoundErrRef.current = err;
            purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
            onMeetingNotFoundRef.current();
          }
          return;
        }
        if (isStaleSessionError(err)) {
          return;
        }
        setSaveFeedback({
          tone: 'danger',
          text: err?.reason
            ? formatOutcomeError({
                reason: err.reason,
                retryAfterSeconds: err.retryAfterSeconds ?? null,
              })
            : t('meetings.detail.chapters.loadError'),
        });
        return;
      }

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      const nextVisible = selectVisibleMeetingChapters(refreshed.data, { isRecorder, role });
      const base = nextVisible.draft.length > 0 ? nextVisible.draft : nextVisible.published;
      setDraftRows(editing ? chaptersToDraftRows(base) : null);
      setEditBasedOn(nextVisible.draftVersion);
      setStaleConflict(false);
      setSaveFeedback(null);
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setReloading(false);
        }
      }
    }
  }

  async function handleRetryChapters() {
    if (
      !mountedRef.current ||
      retryingChaptersRef.current ||
      anyBusy ||
      isReadOnly ||
      !hasLiveDetail ||
      Boolean(chaptersQuery.isFetching)
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const retrySeq = ++retryChaptersSeqRef.current;
    retryingChaptersRef.current = true;
    setRetryingChapters(true);
    try {
      await chaptersQuery.refetch();
    } catch {
      // Refetch failures surface through TanStack Query error state.
    } finally {
      if (retryChaptersSeqRef.current === retrySeq && scopeRef.current === activeScope) {
        retryingChaptersRef.current = false;
        if (mountedRef.current) {
          setRetryingChapters(false);
        }
      }
    }
  }

  async function handleRetryStatus() {
    if (
      !mountedRef.current ||
      retryingStatusRef.current ||
      anyBusy ||
      isReadOnly ||
      !hasLiveDetail ||
      !aiEnabled ||
      !canEdit ||
      Boolean(chaptersStatusQuery.isFetching)
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const retrySeq = ++retryStatusSeqRef.current;
    retryingStatusRef.current = true;
    setRetryingStatus(true);
    try {
      await chaptersStatusQuery.refetch();
    } catch {
      // Refetch failures surface through TanStack Query error state.
    } finally {
      if (retryStatusSeqRef.current === retrySeq && scopeRef.current === activeScope) {
        retryingStatusRef.current = false;
        if (mountedRef.current) {
          setRetryingStatus(false);
        }
      }
    }
  }

  async function handleConfirmChaptersReviewed() {
    if (
      !mountedRef.current ||
      actingRef.current ||
      anyBusy ||
      actionsDisabled ||
      !canEdit ||
      visible.unreadDraftIds.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionSeq = ++actionSeqRef.current;
    const targetIds = [...visible.unreadDraftIds];
    actingRef.current = true;
    setConfirmingRead(true);
    setSaveFeedback(null);

    try {
      const outcome = await reviewMeetingDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
              return;
            }
            void session.reportKernelError(err);
          },
        },
        {
          meetingId,
          isRecorder,
          role,
          confirmed: true,
          ids: targetIds,
        },
      );

      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onMeetingNotFoundRef.current();
          return;
        }
        setSaveFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      const reviewedIds = new Set(targetIds);
      let refreshedData: MeetingChapters | undefined;
      const refreshed = await chaptersQuery.refetch();
      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      if (!refreshed.isError) {
        refreshedData = refreshed.data;
      }
      await onChaptersMutatedRef.current?.();
      if (actionSeqRef.current !== actionSeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (refreshedData) {
        const nextVisible = selectVisibleMeetingChapters(refreshedData, { isRecorder, role });
        const allReviewedClean = nextVisible.unreadDraftIds.length === 0;
        setEditBasedOn(nextVisible.draftVersion);
        setDraftRows((prev) =>
          prev
            ? prev.map((row) =>
                allReviewedClean || reviewedIds.has(row.key) ? { ...row, tainted: false } : row,
              )
            : prev,
        );
      }
      setSaveFeedback({ tone: 'info', text: t('meetings.detail.chapters.confirmedSuccess') });
    } finally {
      if (actionSeqRef.current === actionSeq && scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setConfirmingRead(false);
        }
      }
    }
  }

  async function handleRunVyChapters() {
    if (!mountedRef.current || actingRef.current || anyBusy || !canRunVy) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const vySeq = ++vyActionSeqRef.current;
    actingRef.current = true;
    vyActingRef.current = true;
    setRunningVy(true);
    setVyFeedback(null);
    setVyReadyRunId(null);

    try {
      const outcome = await runMeetingChaptersWithVy(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) return;
            void session.reportKernelError(err);
          },
        },
        {
          meetingId,
          isRecorder,
          role,
          aiEnabled,
          hasTranscript: hasTranscript || transcriptSegments.length > 0,
        },
      );

      if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onMeetingNotFoundRef.current();
          return;
        }
        void qc.invalidateQueries({ queryKey: chaptersStatusQueryKey, exact: true });
        if (
          outcome.reason === 'chapters-already-copied' ||
          outcome.reason === 'chapters-stale' ||
          outcome.reason === 'summary-result-unavailable'
        ) {
          setVyReadyRunId(null);
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      void qc.invalidateQueries({ queryKey: chaptersStatusQueryKey, exact: true });

      if (outcome.value.state === 'failed') {
        setVyFeedback({
          tone: 'danger',
          text: t(mapVyChaptersErrorCode(outcome.value.errorCode)),
        });
        return;
      }

      // Strictly keep as tainted preview; never auto-copy into draft chapters.
      setVyReadyRunId(outcome.value.runId);
    } finally {
      if (vyActionSeqRef.current === vySeq && scopeRef.current === activeScope) {
        vyActingRef.current = false;
        actingRef.current = false;
        if (mountedRef.current) {
          setRunningVy(false);
        }
      }
    }
  }

  async function handleCopyVyChapters() {
    if (
      !mountedRef.current ||
      actingRef.current ||
      anyBusy ||
      editing ||
      !vyReadyRunId ||
      isReadOnly ||
      !aiEnabled ||
      !canEdit
    ) {
      return;
    }
    const targetRunId = vyReadyRunId;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const vySeq = ++vyActionSeqRef.current;
    actingRef.current = true;
    vyActingRef.current = true;
    setCopyingVy(true);
    setVyFeedback(null);

    try {
      const outcome = await copyMeetingVyChaptersToDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) return;
            void session.reportKernelError(err);
          },
        },
        {
          meetingId,
          runId: targetRunId,
          isRecorder,
          role,
          aiEnabled,
        },
      );

      if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeChapterCaches(chaptersQueryKey, chaptersStatusQueryKey);
          onMeetingNotFoundRef.current();
          return;
        }
        if (
          outcome.reason === 'chapters-already-copied' ||
          outcome.reason === 'chapters-stale' ||
          outcome.reason === 'summary-result-unavailable'
        ) {
          setVyReadyRunId(null);
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      await qc.invalidateQueries({ queryKey: chaptersQueryKey, exact: true });
      if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      await onChaptersMutatedRef.current?.();
      if (vyActionSeqRef.current !== vySeq || !isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      setVyReadyRunId(null);
      setEditing(false);
      setDraftRows(null);
      setEditBasedOn(undefined);
      const copiedText =
        outcome.value.dropped > 0
          ? `${t('meetings.detail.chapters.vy.copiedSuccess', { count: String(outcome.value.chapters) })} ${t('meetings.detail.chapters.vy.copiedDropped', { count: String(outcome.value.dropped) })}`
          : t('meetings.detail.chapters.vy.copiedSuccess', {
              count: String(outcome.value.chapters),
            });
      setVyFeedback({ tone: 'info', text: copiedText });
    } finally {
      if (vyActionSeqRef.current === vySeq && scopeRef.current === activeScope) {
        vyActingRef.current = false;
        actingRef.current = false;
        if (mountedRef.current) {
          setCopyingVy(false);
        }
      }
    }
  }

  function renderChapterList(chapters: readonly MeetingChapter[], prefix: string) {
    return (
      <View style={{ gap: 8 }}>
        {chapters.map((chapter) => {
          const safeStartSeconds = sanitizeChapterStartSeconds(chapter.startSeconds);
          const clock =
            (safeStartSeconds !== null ? formatTranscriptClock(safeStartSeconds) : null) ??
            '00:00';
          const safeTitle = sanitizeHermesDisplayLine(chapter.title);
          return (
            <Pressable
              key={`${prefix}-${chapter.id}`}
              accessibilityRole="button"
              accessibilityLabel={t('meetings.detail.chapters.jumpA11y', {
                title: safeTitle,
                time: clock,
              })}
              accessibilityState={{ disabled: safeStartSeconds === null }}
              disabled={safeStartSeconds === null}
              onPress={() => {
                if (safeStartSeconds !== null) {
                  onJumpToChapter(safeStartSeconds);
                }
              }}
              style={{
                minHeight: 48,
                borderWidth: 1,
                borderColor: palette.border,
                borderRadius: 10,
                paddingHorizontal: 12,
                paddingVertical: 10,
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                backgroundColor: palette.background,
                opacity: safeStartSeconds === null ? 0.55 : 1,
              }}
            >
              <Badge label={clock} tone="info" />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {safeTitle}
                </Text>
                {chapter.tainted && isRecorder ? (
                  <Badge label={t('meetings.detail.chapters.unreadBadge')} tone="warn" />
                ) : null}
              </View>
            </Pressable>
          );
        })}
      </View>
    );
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.chapters.heading')}</SectionHeading>
        {isRecorder && !editing && canEdit && !actionsDisabled ? (
          <SecondaryButton
            label={t('meetings.detail.chapters.editButton')}
            disabled={anyBusy}
            onPress={handleOpenEditor}
          />
        ) : isRecorder && editing ? (
          <SecondaryButton
            label={t('meetings.detail.chapters.closeEditButton')}
            disabled={saving || reloading}
            onPress={handleCloseEditor}
          />
        ) : null}
      </View>

      <Body tone="muted">
        {isRecorder ? t('meetings.detail.chapters.draftNote') : t('meetings.detail.chapters.readerNote')}
      </Body>

      {isReadOnly ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="warn">
            <Body tone="warning">{t('meetings.detail.chapters.offlineNote')}</Body>
          </Banner>
        </View>
      ) : chaptersQuery.isPending && hasLiveDetail && hasStrictUserBinding ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.chapters.loading')} />
          <Body tone="muted">{t('meetings.detail.chapters.loading')}</Body>
        </View>
      ) : chaptersHasVisibleError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {chaptersQuery.error?.reason
                  ? formatOutcomeError({
                      reason: chaptersQuery.error.reason,
                      retryAfterSeconds: chaptersQuery.error.retryAfterSeconds ?? null,
                    })
                  : t('meetings.detail.chapters.loadError')}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.detail.chapters.retry')}
            busy={retryingChapters}
            disabled={
              anyBusy ||
              isReadOnly ||
              !hasLiveDetail ||
              !hasStrictUserBinding ||
              retryingChapters ||
              Boolean(chaptersQuery.isFetching)
            }
            onPress={() => void handleRetryChapters()}
          />
        </View>
      ) : chaptersQuery.isError ? (
        hasLiveDetail && hasStrictUserBinding && Boolean(chaptersQuery.isFetching) ? (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <ActivityIndicator accessibilityLabel={t('meetings.detail.chapters.loading')} />
            <Body tone="muted">{t('meetings.detail.chapters.loading')}</Body>
          </View>
        ) : null
      ) : (
        <View style={{ gap: 12 }}>
          {visible.published.length > 0 ? (
            <View style={{ gap: 8 }}>
              {isRecorder ? (
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.detail.chapters.publishedHeading')}
                </Text>
              ) : null}
              {renderChapterList(visible.published, 'pub')}
            </View>
          ) : null}

          {isRecorder ? (
            <View style={{ gap: 10 }}>
              {visible.draft.length > 0 && !editing ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.chapters.draftHeading')}
                  </Text>
                  {renderChapterList(visible.draft, 'draft')}
                </View>
              ) : null}

              {visible.published.length === 0 && visible.draft.length === 0 && !editing ? (
                <Body tone="muted">
                  {anchorOptions.length === 0
                    ? t('meetings.detail.chapters.noTranscript')
                    : t('meetings.detail.chapters.empty')}
                </Body>
              ) : null}

              {visible.unreadDraftIds.length > 0 && canEdit ? (
                <Banner tone="warn">
                  <Body tone="warning">{t('meetings.detail.chapters.unreadNote')}</Body>
                  <PrimaryButton
                    label={
                      confirmingRead
                        ? t('meetings.detail.chapters.confirmingRead')
                        : t('meetings.detail.chapters.confirmReadButton')
                    }
                    accessibilityLabel={t('meetings.detail.chapters.confirmReadA11y')}
                    busy={confirmingRead}
                    disabled={anyBusy || actionsDisabled}
                    onPress={() => void handleConfirmChaptersReviewed()}
                  />
                </Banner>
              ) : null}

              {editing ? (
                <View style={{ gap: 10 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.chapters.draftHeading')}
                  </Text>

                  {editorRows.length === 0 ? (
                    <Body tone="muted">
                      {anchorOptions.length === 0
                        ? t('meetings.detail.chapters.noTranscript')
                        : t('meetings.detail.chapters.empty')}
                    </Body>
                  ) : null}

                  {editorRows.map((row, idx) => {
                    const rowClock =
                      row.startSeconds !== null
                        ? formatTranscriptClock(row.startSeconds) ?? '00:00'
                        : null;
                    const pickerOpen = pickerRowKey === row.key;

                    return (
                      <View
                        key={row.key}
                        style={{
                          borderWidth: 1,
                          borderColor: palette.border,
                          borderRadius: 10,
                          padding: 10,
                          gap: 8,
                          backgroundColor: palette.background,
                        }}
                      >
                        <TextInput
                          accessibilityLabel={t('meetings.detail.chapters.titleLabel')}
                          placeholder={t('meetings.detail.chapters.titlePlaceholder')}
                          placeholderTextColor={palette.muted}
                          value={row.title}
                          maxLength={CHAPTER_TITLE_MAX}
                          editable={!anyBusy && !staleConflict}
                          onChangeText={(val) => handleChangeRowTitle(row.key, val)}
                          style={[
                            styles.input,
                            {
                              borderColor: palette.border,
                              color: palette.text,
                              backgroundColor: palette.surface,
                            },
                          ]}
                        />

                        {row.tainted ? (
                          <Badge label={t('meetings.detail.chapters.unreadBadge')} tone="warn" />
                        ) : null}

                        <View style={styles.actionsRow}>
                          <SecondaryButton
                            label={
                              rowClock
                                ? t('meetings.detail.chapters.anchorSelected', { time: rowClock })
                                : t('meetings.detail.chapters.anchorUnset')
                            }
                            accessibilityLabel={t('meetings.detail.chapters.pickAnchorA11y', {
                              index: String(idx + 1),
                            })}
                            expanded={pickerOpen}
                            disabled={anyBusy || staleConflict || anchorOptions.length === 0}
                            onPress={() => {
                              if (pickerOpen) {
                                setPickerRowKey(null);
                              } else {
                                setVisibleAnchorLimit(ANCHOR_PAGE_SIZE);
                                setPickerRowKey(row.key);
                              }
                            }}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.chapters.moveUp')}
                            accessibilityLabel={t('meetings.detail.chapters.moveUpA11y', {
                              index: String(idx + 1),
                            })}
                            disabled={anyBusy || staleConflict || idx === 0}
                            onPress={() => handleMoveRow(idx, 'up')}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.chapters.moveDown')}
                            accessibilityLabel={t('meetings.detail.chapters.moveDownA11y', {
                              index: String(idx + 1),
                            })}
                            disabled={anyBusy || staleConflict || idx === editorRows.length - 1}
                            onPress={() => handleMoveRow(idx, 'down')}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.chapters.remove')}
                            accessibilityLabel={t('meetings.detail.chapters.removeA11y', {
                              index: String(idx + 1),
                            })}
                            disabled={anyBusy || staleConflict}
                            onPress={() => handleRemoveRow(row.key)}
                          />
                        </View>

                        {pickerOpen ? (
                          <View
                            style={{
                              borderWidth: 1,
                              borderColor: palette.border,
                              borderRadius: 8,
                              padding: 8,
                              gap: 6,
                              backgroundColor: palette.surface,
                            }}
                          >
                            <View style={styles.row}>
                              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                                {t('meetings.detail.chapters.pickAnchorHeading')}
                              </Text>
                              <SecondaryButton
                                label={t('meetings.detail.chapters.closePicker')}
                                onPress={() => setPickerRowKey(null)}
                              />
                            </View>
                            {(() => {
                              const sliced = anchorOptions.slice(0, visibleAnchorLimit);
                              const selectedOutside =
                                row.startSeconds !== null &&
                                !sliced.some((opt) => opt.second === row.startSeconds)
                                  ? anchorOptions.find((opt) => opt.second === row.startSeconds) ?? null
                                  : null;
                              const displayedAnchors = selectedOutside
                                ? [selectedOutside, ...sliced]
                                : sliced;
                              const remainingAnchors = Math.max(0, anchorOptions.length - visibleAnchorLimit);
                              return (
                                <>
                                  {displayedAnchors.map((option) => {
                                    const selected = row.startSeconds === option.second;
                                    const safeClock =
                                      sanitizeHermesDisplayLine(option.clock) || '00:00';
                                    const safeSnippet = sanitizeHermesDisplayLine(option.snippet);
                                    const safeOptionLabel = safeSnippet
                                      ? `${safeClock} · ${safeSnippet}`
                                      : safeClock;
                                    return (
                                      <Pressable
                                        key={`${row.key}-anc-${option.second}`}
                                        accessibilityRole="button"
                                        accessibilityLabel={safeOptionLabel}
                                        accessibilityState={{ selected }}
                                        onPress={() => handleSelectRowAnchor(row.key, option.second)}
                                        style={{
                                          minHeight: 48,
                                          borderRadius: 8,
                                          borderWidth: 1,
                                          borderColor: selected ? palette.primary : palette.border,
                                          backgroundColor: selected ? palette.badgeBg : palette.background,
                                          paddingHorizontal: 10,
                                          paddingVertical: 8,
                                          justifyContent: 'center',
                                        }}
                                      >
                                        <Text
                                          numberOfLines={2}
                                          style={[
                                            styles.meta,
                                            {
                                              color: selected ? palette.badgeText : palette.text,
                                              fontWeight: selected ? '600' : '400',
                                            },
                                          ]}
                                        >
                                          {safeOptionLabel}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}
                                  {remainingAnchors > 0 ? (
                                    <SecondaryButton
                                      label={t('meetings.detail.chapters.showMoreAnchors', {
                                        count: String(Math.min(ANCHOR_PAGE_SIZE, remainingAnchors)),
                                      })}
                                      onPress={() =>
                                        setVisibleAnchorLimit((prev) => prev + ANCHOR_PAGE_SIZE)
                                      }
                                    />
                                  ) : null}
                                </>
                              );
                            })()}
                          </View>
                        ) : null}
                      </View>
                    );
                  })}

                  {editorRows.length >= CHAPTERS_MAX ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.chapters.limitNotice', { max: String(CHAPTERS_MAX) })}
                    </Text>
                  ) : null}

                  {saveCheck &&
                  !saveCheck.ok &&
                  saveCheck.reason !== 'chapter-title-empty' &&
                  !staleConflict &&
                  !saveFeedback ? (
                    <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                      <Banner tone="warn">
                        <Body tone="warning">{t(safeMeetingErrorKey(saveCheck.reason))}</Body>
                      </Banner>
                    </View>
                  ) : null}

                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.detail.chapters.addButton')}
                      accessibilityLabel={t('meetings.detail.chapters.addA11y')}
                      disabled={
                        anyBusy ||
                        staleConflict ||
                        editorRows.length >= CHAPTERS_MAX ||
                        anchorOptions.length === 0
                      }
                      onPress={handleAddRow}
                    />
                    <PrimaryButton
                      label={
                        saving
                          ? t('meetings.detail.chapters.saving')
                          : t('meetings.detail.chapters.saveButton')
                      }
                      accessibilityLabel={t('meetings.detail.chapters.saveA11y')}
                      busy={saving}
                      disabled={anyBusy || staleConflict || (saveCheck !== null && !saveCheck.ok)}
                      onPress={() => void handleSaveChapters()}
                    />
                  </View>
                </View>
              ) : null}

              {staleConflict ? (
                <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Banner tone="danger">
                    <Body tone="danger">{t('meetings.detail.chapters.staleConflict')}</Body>
                    <SecondaryButton
                      label={t('meetings.detail.chapters.reloadLatest')}
                      accessibilityLabel={t('meetings.detail.chapters.reloadA11y')}
                      busy={reloading}
                      disabled={anyBusy || isReadOnly || !hasLiveDetail}
                      onPress={() => void handleReloadLatestChapters()}
                    />
                  </Banner>
                </View>
              ) : null}

              {saveFeedback ? (
                <View
                  accessibilityLiveRegion="polite"
                  {...(saveFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                >
                  <Banner tone={saveFeedback.tone}>
                    <Body
                      tone={
                        saveFeedback.tone === 'danger'
                          ? 'danger'
                          : saveFeedback.tone === 'warn'
                            ? 'warning'
                            : 'normal'
                      }
                    >
                      {saveFeedback.text}
                    </Body>
                  </Banner>
                </View>
              ) : null}

              {/* Recorder-only Vy auto-chapters preview box: tainted preview, explicit human tap to copy. */}
              <View
                style={{
                  borderWidth: 1,
                  borderColor: palette.border,
                  borderRadius: 10,
                  padding: 12,
                  gap: 8,
                  backgroundColor: palette.background,
                }}
              >
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.detail.chapters.vy.heading')}
                </Text>
                {!aiEnabled ? (
                  <Body tone="muted">{t('meetings.detail.chapters.vy.aiOffHint')}</Body>
                ) : !(hasTranscript || transcriptSegments.length > 0) ? (
                  <Body tone="muted">{t('meetings.detail.chapters.vy.noTranscriptHint')}</Body>
                ) : ((chaptersStatusQuery.isPending && hasStrictUserBinding) ||
                    (chaptersStatusQuery.isError &&
                      !statusHasVisibleError &&
                      hasStrictUserBinding &&
                      Boolean(chaptersStatusQuery.isFetching))) &&
                  canEdit &&
                  !isReadOnly &&
                  hasLiveDetail ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator accessibilityLabel={t('meetings.detail.vy.checking')} />
                    <Body tone="muted">{t('meetings.detail.vy.checking')}</Body>
                  </View>
                ) : statusHasVisibleError && !isReadOnly && hasLiveDetail ? (
                  <View style={{ gap: 8 }}>
                    <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                      <Banner tone="danger">
                        <Body tone="danger">
                          {chaptersStatusQuery.error?.reason
                            ? formatOutcomeError({
                                reason: chaptersStatusQuery.error.reason,
                                retryAfterSeconds: chaptersStatusQuery.error.retryAfterSeconds ?? null,
                              })
                            : t('meetings.detail.chapters.vy.codes.default')}
                        </Body>
                      </Banner>
                    </View>
                    <SecondaryButton
                      label={t('meetings.detail.chapters.retry')}
                      busy={retryingStatus}
                      disabled={
                        anyBusy ||
                        isReadOnly ||
                        !hasLiveDetail ||
                        !canEdit ||
                        !hasStrictUserBinding ||
                        retryingStatus ||
                        Boolean(chaptersStatusQuery.isFetching)
                      }
                      onPress={() => void handleRetryStatus()}
                    />
                  </View>
                ) : chaptersStatus !== null && !chaptersStatus.enabled ? (
                  <Body tone="muted">
                    {t(mapVySummaryStatusReasonKey(chaptersStatus.reason ?? 'off'))}
                  </Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    <Body tone="muted">{t('meetings.detail.chapters.vy.desc')}</Body>

                    {vyReadyRunId ? (
                      <Banner tone="warn">
                        <Badge label={t('meetings.detail.chapters.vy.taintedBadge')} tone="warn" />
                        <Body tone="warning">{t('meetings.detail.chapters.vy.taintedBanner')}</Body>
                        {visible.hasModelDraft ? (
                          <Body tone="muted">{t('meetings.detail.chapters.vy.copyReplacesHint')}</Body>
                        ) : null}
                        <View style={styles.actionsRow}>
                          <PrimaryButton
                            label={
                              copyingVy
                                ? t('meetings.detail.chapters.vy.copying')
                                : t('meetings.detail.chapters.vy.copyButton')
                            }
                            accessibilityLabel={t('meetings.detail.chapters.vy.copyA11y')}
                            busy={copyingVy}
                            disabled={anyBusy || editing}
                            onPress={() => void handleCopyVyChapters()}
                          />
                          <SecondaryButton
                            label={t('meetings.detail.chapters.vy.dismissPreview')}
                            accessibilityLabel={t('meetings.detail.chapters.vy.dismissA11y')}
                            disabled={anyBusy}
                            onPress={() => setVyReadyRunId(null)}
                          />
                        </View>
                      </Banner>
                    ) : (
                      <SecondaryButton
                        label={
                          runningVy
                            ? t('meetings.detail.chapters.vy.running')
                            : vyFeedback?.tone === 'danger'
                              ? t('meetings.detail.chapters.vy.rerunButton')
                              : t('meetings.detail.chapters.vy.runButton')
                        }
                        accessibilityLabel={t('meetings.detail.chapters.vy.runA11y')}
                        busy={runningVy}
                        disabled={anyBusy || !canRunVy}
                        onPress={() => void handleRunVyChapters()}
                      />
                    )}
                  </View>
                )}

                {vyFeedback ? (
                  <View
                    accessibilityLiveRegion="polite"
                    {...(vyFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
                  >
                    <Banner tone={vyFeedback.tone}>
                      <Body
                        tone={
                          vyFeedback.tone === 'danger'
                            ? 'danger'
                            : vyFeedback.tone === 'warn'
                              ? 'warning'
                              : 'normal'
                        }
                      >
                        {vyFeedback.text}
                      </Body>
                    </Banner>
                  </View>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
