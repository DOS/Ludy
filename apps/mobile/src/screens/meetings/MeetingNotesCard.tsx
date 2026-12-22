// SPDX-License-Identifier: AGPL-3.0-only
// Mobile recorder private rough notes card ("Ghi chú của tôi"): optimistic-locked load/save/clear,
// tappable [mm:ss] / [h:mm:ss] live bookmark seek into AudioMiniPlayerCard, and Vy's tainted
// "Viết lại đầy đủ" expansion preview requiring explicit human tap to copy into draft minutes (issue #9632, Refs #4889).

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
  copyMeetingVySummaryToDraft,
  enhanceMeetingNotesWithVy,
  loadMeetingNotes,
  loadMeetingNotesEnhancePreview,
  loadMeetingSummaryStatus,
  saveMeetingNotes,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canEnhanceMeetingNotes,
  canViewMeetingNotes,
  countNoteCodePoints,
  draftAfterNotesSave,
  editMeetingNotes,
  extractNoteBookmarks,
  formatTranscriptClock,
  mapVySummaryErrorCode,
  mapVySummaryStatusReasonKey,
  NOTES_BODY_MAX,
  parseNoteTimestamps,
  resolveEnhancedSectionHeading,
  safeMeetingErrorKey,
  withinNotesLimit,
  type MeetingNotes,
  type MeetingNotesDraft,
  type MeetingNotesPreview,
  type MeetingSummaryStatus,
  type MinutesTemplateCopy,
} from './model.ts';

export interface MeetingNotesCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  aiEnabled: boolean;
  hasTranscript: boolean;
  minutesTemplate: MinutesTemplateCopy | null;
  canSeekAudio: boolean;
  isReadOnly: boolean;
  isDetailPending: boolean;
  hasLiveDetail: boolean;
  onSeekTo?: (seconds: number) => void;
  onCopiedToDraft: () => Promise<unknown>;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  epoch?: number;
  scope?: string;
};

type NotesActionKind =
  | 'save'
  | 'reload'
  | 'retry-notes'
  | 'retry-summary-status'
  | 'retry-preview'
  | 'enhance'
  | 'copy';

const BIND_WAIT_ATTEMPTS = 20;
const BIND_WAIT_INTERVAL_MS = 50;

/**
 * Strict fail-closed user binding check (#11415): requires a non-empty trimmed `userId`
 * and exact `bound === userId` (never treats `bound === null` or empty strings as valid).
 */
export function isStrictlyBoundNotesUser(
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
 * Validates a seek timestamp in seconds before invoking audio seek (#11415):
 * rejects NaN, Infinity, negative values, and non-numbers.
 */
export function isValidSeekSeconds(seconds: unknown): seconds is number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0;
}

/**
 * Identifies the internal `stale-session` sentinel thrown on tenant/epoch mismatch
 * so UI error banners never flash fake red load errors during sign-out or switching.
 */
export function isStaleSessionQueryError(
  error: { message?: string; reason?: MeetingActionFailureReason } | null | undefined,
): boolean {
  return error?.message === 'stale-session' && error.reason === undefined;
}

/**
 * Identifies query failure reasons that require failing closed (hiding the card)
 * across rough notes, Vy summary status, and Vy expansion preview queries.
 */
export function isFailClosedNotesQueryReason(
  reason: MeetingActionFailureReason | null | undefined,
): boolean {
  return reason === 'module-disabled' || reason === 'auth' || reason === 'not-found';
}

export function MeetingNotesCard(props: MeetingNotesCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    aiEnabled,
    hasTranscript,
    minutesTemplate,
    canSeekAudio,
    isReadOnly,
    isDetailPending,
    hasLiveDetail,
    onSeekTo,
    onCopiedToDraft,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const hasValidScope =
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    serverUrl.trim().length > 0 &&
    orgSlug.trim().length > 0 &&
    meetingId.trim().length > 0;
  const client = useMemo(
    () => (serverUrl.trim().length > 0 ? clientFor(serverUrl) : null),
    [serverUrl],
  );

  const [draft, setDraft] = useState<MeetingNotesDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloadingNotes, setReloadingNotes] = useState(false);
  const [retryingNotes, setRetryingNotes] = useState(false);
  const [retryingSummaryStatus, setRetryingSummaryStatus] = useState(false);
  const [retryingPreview, setRetryingPreview] = useState(false);
  const [staleConflict, setStaleConflict] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);

  const [enhancing, setEnhancing] = useState(false);
  const [enhanceRunId, setEnhanceRunId] = useState<string | null>(null);
  const [copyingPreview, setCopyingPreview] = useState(false);
  const [vyFeedback, setVyFeedback] = useState<{
    tone: 'info' | 'warn' | 'danger';
    text: string;
  } | null>(null);
  const [failClosedScope, setFailClosedScope] = useState<string | null>(null);
  const [, setSessionBindRevision] = useState(0);

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const summaryStatusQueryKey = useMemo(
    () => ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const previewQueryPrefix = useMemo(
    () =>
      ['meetings', 'notes-enhance-preview', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );
  const previewQueryKey = useMemo(
    () => [...previewQueryPrefix, enhanceRunId ?? ''] as const,
    [previewQueryPrefix, enhanceRunId],
  );

  const canView = canViewMeetingNotes({ isRecorder, role });

  const mountedRef = useRef(true);
  const qcRef = useRef(qc);
  const canViewRef = useRef(canView);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const hasValidScopeRef = useRef(hasValidScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const actionSeqRef = useRef(0);
  const activeActionIdRef = useRef<number | null>(null);
  const activeActionKindRef = useRef<NotesActionKind | null>(null);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}\u001f${orgSlug}\u001f${userId ?? ''}\u001f${meetingId}`;
  const scopeRef = useRef(currentScope);
  const prevScopeRef = useRef<{
    scope: string;
    notesQueryKey: readonly unknown[];
    summaryStatusQueryKey: readonly unknown[];
    previewQueryPrefix: readonly unknown[];
  }>({
    scope: currentScope,
    notesQueryKey,
    summaryStatusQueryKey,
    previewQueryPrefix,
  });

  function purgeQueryTarget(
    target: { queryKey: readonly unknown[]; exact?: boolean },
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    if (typeof targetQc.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries(target)).catch(() => undefined);
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc.removeQueries === 'function') {
      try {
        targetQc.removeQueries(target);
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  function purgeCardQueries(
    targetNotesKey: readonly unknown[] = notesQueryKey,
    targetSummaryStatusKey: readonly unknown[] = summaryStatusQueryKey,
    targetPreviewPrefix: readonly unknown[] = previewQueryPrefix,
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    purgeQueryTarget({ queryKey: targetNotesKey, exact: true }, targetQc);
    purgeQueryTarget({ queryKey: targetSummaryStatusKey, exact: true }, targetQc);
    purgeQueryTarget({ queryKey: targetPreviewPrefix }, targetQc);
  }

  function resetTransientState() {
    actionSeqRef.current += 1;
    activeActionIdRef.current = null;
    activeActionKindRef.current = null;
    if (!mountedRef.current) return;
    setDraft(null);
    setSaving(false);
    setReloadingNotes(false);
    setRetryingNotes(false);
    setRetryingSummaryStatus(false);
    setRetryingPreview(false);
    setStaleConflict(false);
    setSaveFeedback(null);
    setEnhancing(false);
    setEnhanceRunId(null);
    setCopyingPreview(false);
    setVyFeedback(null);
  }

  function triggerScopeRevoked(
    activeScope: string,
    targetNotesKey: readonly unknown[] = notesQueryKey,
    targetSummaryStatusKey: readonly unknown[] = summaryStatusQueryKey,
    targetPreviewPrefix: readonly unknown[] = previewQueryPrefix,
  ) {
    resetTransientState();
    if (mountedRef.current && scopeRef.current === activeScope) {
      setFailClosedScope(activeScope);
    }
    purgeCardQueries(targetNotesKey, targetSummaryStatusKey, targetPreviewPrefix);
    onScopeRevokedRef.current();
  }

  function triggerMeetingNotFound(
    activeScope: string,
    targetNotesKey: readonly unknown[] = notesQueryKey,
    targetSummaryStatusKey: readonly unknown[] = summaryStatusQueryKey,
    targetPreviewPrefix: readonly unknown[] = previewQueryPrefix,
  ) {
    resetTransientState();
    if (mountedRef.current && scopeRef.current === activeScope) {
      setFailClosedScope(activeScope);
    }
    purgeCardQueries(targetNotesKey, targetSummaryStatusKey, targetPreviewPrefix);
    onMeetingNotFoundRef.current();
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    if (!hasValidScope) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isStrictlyBoundNotesUser(bound, userId)
    );
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  useEffect(() => {
    qcRef.current = qc;
  }, [qc]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    canViewRef.current = canView;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
    hasValidScopeRef.current = hasValidScope;
  }, [canView, aiEnabled, isReadOnly, hasValidScope]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionSeqRef.current += 1;
      activeActionIdRef.current = null;
      activeActionKindRef.current = null;
    };
  }, []);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      purgeCardQueries(prev.notesQueryKey, prev.summaryStatusQueryKey, prev.previewQueryPrefix);
      prevScopeRef.current = {
        scope: currentScope,
        notesQueryKey,
        summaryStatusQueryKey,
        previewQueryPrefix,
      };
    }
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setFailClosedScope(null);
    resetTransientState();
  }, [currentScope, notesQueryKey, summaryStatusQueryKey, previewQueryPrefix]);

  const isScopeFailClosed = failClosedScope === currentScope;
  const currentSessionState = session.state();
  const hasActiveBoundSession = isSameTenantSessionEpoch(meetingsCache.epoch());
  const awaitingBind =
    canView &&
    hasValidScope &&
    !isScopeFailClosed &&
    !isReadOnly &&
    hasLiveDetail &&
    currentSessionState.status === 'active' &&
    !currentSessionState.readOnly &&
    currentSessionState.serverUrl === serverUrl &&
    currentSessionState.orgSlug === orgSlug &&
    !isStrictlyBoundNotesUser(session.boundUserId(), userId);

  // session.bindUser() updates boundUserId without notifying session.subscribe(); poll briefly while unbound.
  useEffect(() => {
    if (!awaitingBind) return;
    const activeScope = currentScope;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      timer = null;
      if (!mountedRef.current || scopeRef.current !== activeScope) return;
      if (isStrictlyBoundNotesUser(session.boundUserId(), userId)) {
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

  useEffect(() => {
    if (!canView || !hasValidScope || !hasActiveBoundSession) {
      resetTransientState();
      purgeCardQueries();
    }
  }, [
    canView,
    hasValidScope,
    hasActiveBoundSession,
    notesQueryKey,
    summaryStatusQueryKey,
    previewQueryPrefix,
  ]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    let wasStrictlyBound = isSameTenantSessionEpoch(observedEpoch);
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const nowStrictlyBound =
        hasValidScope &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isStrictlyBoundNotesUser(bound, userId);
      const stillValid = !epochChanged && nowStrictlyBound;
      if (!stillValid) {
        if (mountedRef.current) {
          setFailClosedScope(null);
        }
        resetTransientState();
        purgeCardQueries();
      }
      if (mountedRef.current && wasStrictlyBound !== nowStrictlyBound) {
        wasStrictlyBound = nowStrictlyBound;
        setSessionBindRevision((n) => n + 1);
      }
    });
  }, [
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    hasValidScope,
    notesQueryKey,
    summaryStatusQueryKey,
    previewQueryPrefix,
  ]);

  function tryBeginAction(kind: NotesActionKind): number | null {
    if (!mountedRef.current || activeActionIdRef.current !== null) {
      return null;
    }
    const nextId = actionSeqRef.current + 1;
    actionSeqRef.current = nextId;
    activeActionIdRef.current = nextId;
    activeActionKindRef.current = kind;
    return nextId;
  }

  function isActionCurrent(actionId: number, activeScope: string, startEpoch: number): boolean {
    return (
      activeActionIdRef.current === actionId &&
      actionSeqRef.current === actionId &&
      isSameTenantEpoch(activeScope, startEpoch)
    );
  }

  function releaseAction(actionId: number, clearBusy: () => void): void {
    if (activeActionIdRef.current === actionId && actionSeqRef.current === actionId) {
      activeActionIdRef.current = null;
      activeActionKindRef.current = null;
      if (mountedRef.current) {
        clearBusy();
      }
    }
  }

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
  }): string {
    if (
      outcome.reason === 'summary-busy' &&
      typeof outcome.retryAfterSeconds === 'number' &&
      Number.isFinite(outcome.retryAfterSeconds) &&
      outcome.retryAfterSeconds > 0
    ) {
      return t('meetings.detail.vy.error.busyWait', {
        seconds: String(Math.ceil(outcome.retryAfterSeconds)),
      });
    }
    if (
      outcome.reason === 'rate-limited' &&
      typeof outcome.retryAfterSeconds === 'number' &&
      Number.isFinite(outcome.retryAfterSeconds) &&
      outcome.retryAfterSeconds > 0
    ) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(Math.ceil(outcome.retryAfterSeconds)),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  // `meetings.notes.get` is an audited sensitive read: keep staleTime long and disable focus refetch.
  const notesQuery = useQuery<MeetingNotes, QueryReasonError>({
    queryKey: notesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !client ||
        !canViewRef.current ||
        !hasValidScopeRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingNotes>>;
      try {
        outcome = await loadMeetingNotes(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                canViewRef.current &&
                hasValidScopeRef.current &&
                !isReadOnlyRef.current &&
                isSameTenantEpoch(activeScope, startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          { meetingId, isRecorder, role },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !canViewRef.current ||
          !hasValidScopeRef.current ||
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
        !hasValidScopeRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        const err: QueryReasonError = Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            revokedErrRef.current = err;
            triggerScopeRevoked(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        } else if (outcome.reason === 'not-found') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            notFoundErrRef.current = err;
            triggerMeetingNotFound(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        }
        throw err;
      }

      return outcome.value;
    },
    enabled:
      canView &&
      hasValidScope &&
      hasActiveBoundSession &&
      !isScopeFailClosed &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const summaryStatusQuery = useQuery<MeetingSummaryStatus, QueryReasonError>({
    queryKey: summaryStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !client ||
        !canViewRef.current ||
        !hasValidScopeRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingSummaryStatus>>;
      try {
        outcome = await loadMeetingSummaryStatus(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                canViewRef.current &&
                hasValidScopeRef.current &&
                aiEnabledRef.current &&
                !isReadOnlyRef.current &&
                isSameTenantEpoch(activeScope, startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          { meetingId, isRecorder, role, aiEnabled },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !canViewRef.current ||
          !hasValidScopeRef.current ||
          !aiEnabledRef.current ||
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
        !hasValidScopeRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        const err: QueryReasonError = Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            revokedErrRef.current = err;
            triggerScopeRevoked(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        } else if (outcome.reason === 'not-found') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            notFoundErrRef.current = err;
            triggerMeetingNotFound(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        }
        throw err;
      }

      return outcome.value;
    },
    enabled:
      canView &&
      hasValidScope &&
      hasActiveBoundSession &&
      !isScopeFailClosed &&
      aiEnabled &&
      !isReadOnly &&
      hasLiveDetail,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // `meetings.notes.preview` is an audited sensitive read: fetch once per finished runId.
  const previewQuery = useQuery<MeetingNotesPreview, QueryReasonError>({
    queryKey: previewQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      if (
        signal.aborted ||
        !client ||
        !canViewRef.current ||
        !hasValidScopeRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }
      const runId = enhanceRunId;
      if (!runId) {
        throw Object.assign(new Error('invalid-input'), {
          reason: 'invalid-input' as const,
          epoch: startEpoch,
          scope: activeScope,
        });
      }
      let outcome: Awaited<ReturnType<typeof loadMeetingNotesEnhancePreview>>;
      try {
        outcome = await loadMeetingNotesEnhancePreview(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                !signal.aborted &&
                canViewRef.current &&
                hasValidScopeRef.current &&
                aiEnabledRef.current &&
                !isReadOnlyRef.current &&
                isSameTenantEpoch(activeScope, startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          { meetingId, runId, isRecorder, role, aiEnabled },
        );
      } catch (thrown) {
        if (
          signal.aborted ||
          !canViewRef.current ||
          !hasValidScopeRef.current ||
          !aiEnabledRef.current ||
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
        !hasValidScopeRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !isSameTenantEpoch(activeScope, startEpoch)
      ) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        const err: QueryReasonError = Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: activeScope,
        });
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            revokedErrRef.current = err;
            triggerScopeRevoked(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        } else if (outcome.reason === 'not-found') {
          if (isSameTenantEpoch(activeScope, startEpoch)) {
            notFoundErrRef.current = err;
            triggerMeetingNotFound(
              activeScope,
              notesQueryKey,
              summaryStatusQueryKey,
              previewQueryPrefix,
            );
          }
        }
        throw err;
      }

      return outcome.value;
    },
    enabled:
      canView &&
      hasValidScope &&
      hasActiveBoundSession &&
      !isScopeFailClosed &&
      aiEnabled &&
      !isReadOnly &&
      hasLiveDetail &&
      enhanceRunId !== null,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const errors = [
      notesQuery.isError ? notesQuery.error : null,
      summaryStatusQuery.isError ? summaryStatusQuery.error : null,
      previewQuery.isError ? previewQuery.error : null,
    ];
    let matchedRevoked: QueryReasonError | null = null;
    let matchedNotFound: QueryReasonError | null = null;
    for (const err of errors) {
      if (!err || isStaleSessionQueryError(err)) continue;
      if (err.scope !== undefined && err.scope !== scopeRef.current) continue;
      if (!matchedRevoked && (err.reason === 'module-disabled' || err.reason === 'auth')) {
        matchedRevoked = err;
      }
      if (!matchedNotFound && err.reason === 'not-found') {
        matchedNotFound = err;
      }
    }
    if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (!matchedNotFound) {
      notFoundErrRef.current = null;
    }
    if (!mountedRef.current) {
      return;
    }
    let handled = false;
    if (matchedRevoked && matchedRevoked !== revokedErrRef.current) {
      const errEpoch =
        typeof matchedRevoked.epoch === 'number' ? matchedRevoked.epoch : meetingsCache.epoch();
      if (isSameTenantSessionEpoch(errEpoch)) {
        revokedErrRef.current = matchedRevoked;
        triggerScopeRevoked(scopeRef.current);
        handled = true;
      }
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      const errEpoch =
        typeof matchedNotFound.epoch === 'number' ? matchedNotFound.epoch : meetingsCache.epoch();
      if (isSameTenantSessionEpoch(errEpoch)) {
        notFoundErrRef.current = matchedNotFound;
        if (!handled) {
          triggerMeetingNotFound(scopeRef.current);
        } else {
          onMeetingNotFoundRef.current();
        }
      }
    }
  }, [
    notesQuery.isError,
    notesQuery.error,
    summaryStatusQuery.isError,
    summaryStatusQuery.error,
    previewQuery.isError,
    previewQuery.error,
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    hasValidScope,
    notesQueryKey,
    summaryStatusQueryKey,
    previewQueryPrefix,
  ]);

  useEffect(() => {
    if (!aiEnabled || isReadOnly) {
      setEnhanceRunId(null);
      if (!aiEnabled) {
        setVyFeedback(null);
        purgeQueryTarget({ queryKey: summaryStatusQueryKey, exact: true });
        purgeQueryTarget({ queryKey: previewQueryPrefix });
        const kind = activeActionKindRef.current;
        if (
          kind === 'enhance' ||
          kind === 'copy' ||
          kind === 'retry-summary-status' ||
          kind === 'retry-preview'
        ) {
          actionSeqRef.current += 1;
          activeActionIdRef.current = null;
          activeActionKindRef.current = null;
          setEnhancing(false);
          setCopyingPreview(false);
          setRetryingSummaryStatus(false);
          setRetryingPreview(false);
        }
      }
    }
  }, [aiEnabled, isReadOnly, summaryStatusQueryKey, previewQueryPrefix]);

  const savedBody = notesQuery.data?.body ?? '';
  const loadedUpdatedAt = notesQuery.data?.updatedAt ?? null;
  const text = draft?.text ?? savedBody;
  const dirty = draft !== null && draft.text.trim() !== savedBody.trim();
  const codePointCount = useMemo(() => countNoteCodePoints(text), [text]);
  const overLimit = codePointCount > NOTES_BODY_MAX;
  const bookmarks = useMemo(() => extractNoteBookmarks(text), [text]);

  if (!canView || !hasValidScope || isScopeFailClosed) {
    return null;
  }

  const anyBusy =
    saving ||
    reloadingNotes ||
    retryingNotes ||
    retryingSummaryStatus ||
    retryingPreview ||
    enhancing ||
    copyingPreview;
  const actionsDisabled =
    isReadOnly ||
    !hasActiveBoundSession ||
    isDetailPending ||
    !hasLiveDetail ||
    notesQuery.isPending ||
    notesQuery.isError;
  const summaryStatus = summaryStatusQuery.isError ? null : (summaryStatusQuery.data ?? null);
  const summaryEnabled = summaryStatus?.enabled === true;
  const canRunEnhance = canEnhanceMeetingNotes({
    isRecorder,
    role,
    aiEnabled,
    summaryEnabled,
    hasTranscript,
    savedBody,
    dirty,
    isReadOnly: actionsDisabled,
  });
  const canTapSeek = canSeekAudio && typeof onSeekTo === 'function';
  const willClearNotes = text.trim().length === 0 && savedBody.trim().length > 0;

  async function handleSaveNotes() {
    if (anyBusy || actionsDisabled || !dirty || overLimit || staleConflict || !client) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      return;
    }
    const actionId = tryBeginAction('save');
    if (actionId === null) {
      return;
    }
    const sentText = text;
    const basedOn = draft ? draft.basedOn : loadedUpdatedAt;

    setSaving(true);
    setSaveFeedback(null);

    try {
      const outcome = await saveMeetingNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isActionCurrent(actionId, activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          body: sentText,
          basedOn,
          isRecorder,
          role,
        },
      );

      if (!outcome.ok) {
        if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevoked(activeScope);
          return;
        }
        if (outcome.reason === 'not-found') {
          triggerMeetingNotFound(activeScope);
          return;
        }
        if (outcome.reason === 'notes-stale' || outcome.reason === 'stale') {
          setStaleConflict(true);
          setSaveFeedback({ tone: 'danger', text: t('meetings.detail.notes.error.stale') });
          return;
        }
        setSaveFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      if (!isActionCurrent(actionId, activeScope, startEpoch)) {
        if (scopeRef.current !== activeScope && isSameTenantSessionEpoch(startEpoch)) {
          void qcRef.current.invalidateQueries({ queryKey: notesQueryKey, exact: true });
        }
        return;
      }

      qcRef.current.setQueryData<MeetingNotes>(notesQueryKey, {
        meetingId,
        body: outcome.value.saved ? sentText.trim() : '',
        updatedAt: outcome.value.updatedAt,
      });

      setDraft((prev) => draftAfterNotesSave(prev, sentText, outcome.value.updatedAt));
      setStaleConflict(false);
      setEnhanceRunId(null);
      setVyFeedback(null);
      setSaveFeedback({
        tone: 'info',
        text: outcome.value.saved
          ? t('meetings.detail.notes.savedSuccess')
          : t('meetings.detail.notes.clearedSuccess'),
      });
    } finally {
      releaseAction(actionId, () => setSaving(false));
    }
  }

  async function handleReloadLatestNotes() {
    if (anyBusy || isReadOnly || !hasLiveDetail) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('reload');
    if (actionId === null) return;
    setReloadingNotes(true);

    try {
      let refreshed: Awaited<ReturnType<typeof notesQuery.refetch>>;
      try {
        refreshed = await notesQuery.refetch();
      } catch {
        if (isActionCurrent(actionId, activeScope, startEpoch)) {
          setSaveFeedback({ tone: 'danger', text: t('meetings.detail.notes.loadError') });
        }
        return;
      }
      if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
      if (refreshed.isError) {
        if (isStaleSessionQueryError(refreshed.error)) return;
        const reason = refreshed.error?.reason ?? null;
        if (reason === 'module-disabled' || reason === 'auth') {
          if (refreshed.error !== revokedErrRef.current) {
            revokedErrRef.current = refreshed.error ?? null;
            triggerScopeRevoked(activeScope);
          }
          return;
        }
        if (reason === 'not-found') {
          if (refreshed.error !== notFoundErrRef.current) {
            notFoundErrRef.current = refreshed.error ?? null;
            triggerMeetingNotFound(activeScope);
          }
          return;
        }
        setSaveFeedback({
          tone: 'danger',
          text: reason
            ? formatOutcomeError({
                reason,
                retryAfterSeconds: refreshed.error?.retryAfterSeconds,
              })
            : t('meetings.detail.notes.loadError'),
        });
        return;
      }
      setDraft(null);
      setStaleConflict(false);
      setEnhanceRunId(null);
      setVyFeedback(null);
      setSaveFeedback(null);
    } finally {
      releaseAction(actionId, () => setReloadingNotes(false));
    }
  }

  function handleRetryFailClosedOutcome(
    actionId: number,
    activeScope: string,
    startEpoch: number,
    refreshed: { isError?: boolean; error?: QueryReasonError | null } | null | undefined,
  ) {
    if (
      !refreshed?.isError ||
      !refreshed.error ||
      isStaleSessionQueryError(refreshed.error) ||
      !isActionCurrent(actionId, activeScope, startEpoch)
    ) {
      return;
    }
    const reason = refreshed.error.reason ?? null;
    if (reason === 'module-disabled' || reason === 'auth') {
      if (refreshed.error !== revokedErrRef.current) {
        revokedErrRef.current = refreshed.error;
        triggerScopeRevoked(activeScope);
      }
    } else if (reason === 'not-found') {
      if (refreshed.error !== notFoundErrRef.current) {
        notFoundErrRef.current = refreshed.error;
        triggerMeetingNotFound(activeScope);
      }
    }
  }

  async function handleRetryNotes() {
    if (anyBusy || isReadOnly || !hasLiveDetail) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('retry-notes');
    if (actionId === null) return;
    setRetryingNotes(true);

    try {
      const refreshed = await notesQuery.refetch();
      handleRetryFailClosedOutcome(actionId, activeScope, startEpoch, refreshed);
    } catch {
      // Query error state remains surfaced by notesQuery.
    } finally {
      releaseAction(actionId, () => setRetryingNotes(false));
    }
  }

  async function handleRetrySummaryStatus() {
    if (anyBusy || isReadOnly || !hasLiveDetail || !aiEnabled) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('retry-summary-status');
    if (actionId === null) return;
    setRetryingSummaryStatus(true);

    try {
      const refreshed = await summaryStatusQuery.refetch();
      handleRetryFailClosedOutcome(actionId, activeScope, startEpoch, refreshed);
    } catch {
      // Query error state remains surfaced by summaryStatusQuery.
    } finally {
      releaseAction(actionId, () => setRetryingSummaryStatus(false));
    }
  }

  async function handleRetryPreview() {
    if (anyBusy || isReadOnly || !hasLiveDetail || !aiEnabled || enhanceRunId === null) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('retry-preview');
    if (actionId === null) return;
    setRetryingPreview(true);

    try {
      const refreshed = await previewQuery.refetch();
      handleRetryFailClosedOutcome(actionId, activeScope, startEpoch, refreshed);
    } catch {
      // Query error state remains surfaced by previewQuery.
    } finally {
      releaseAction(actionId, () => setRetryingPreview(false));
    }
  }

  async function handleEnhanceWithVy() {
    if (anyBusy || !canRunEnhance || !client) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('enhance');
    if (actionId === null) return;
    setEnhancing(true);
    setVyFeedback(null);
    setEnhanceRunId(null);

    try {
      const outcome = await enhanceMeetingNotesWithVy(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isActionCurrent(actionId, activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          isRecorder,
          role,
          aiEnabled,
          hasTranscript,
          savedBody,
        },
      );

      const isFailClosed = !outcome.ok && isFailClosedNotesQueryReason(outcome.reason);
      if (!isFailClosed && isSameTenantSessionEpoch(startEpoch)) {
        void qcRef.current.invalidateQueries({ queryKey: summaryStatusQueryKey, exact: true });
      }

      if (!isActionCurrent(actionId, activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevoked(activeScope);
          return;
        }
        if (outcome.reason === 'not-found') {
          triggerMeetingNotFound(activeScope);
          return;
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      if (outcome.value.state === 'failed') {
        setVyFeedback({
          tone: 'danger',
          text: t(mapVySummaryErrorCode(outcome.value.errorCode)),
        });
        return;
      }

      // Strictly keep as tainted preview; never auto-copy into draft minutes.
      setEnhanceRunId(outcome.value.runId);
    } finally {
      releaseAction(actionId, () => setEnhancing(false));
    }
  }

  async function handleCopyPreviewToDraft() {
    if (anyBusy || !enhanceRunId || isReadOnly || !hasLiveDetail || !aiEnabled || !client) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction('copy');
    if (actionId === null) return;
    const targetRunId = enhanceRunId;
    setCopyingPreview(true);
    setVyFeedback(null);

    try {
      const outcome = await copyMeetingVySummaryToDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isActionCurrent(actionId, activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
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

      if (!outcome.ok) {
        if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          triggerScopeRevoked(activeScope);
          return;
        }
        if (outcome.reason === 'not-found') {
          triggerMeetingNotFound(activeScope);
          return;
        }
        if (outcome.reason === 'draft-exists') {
          setVyFeedback({ tone: 'warn', text: t('meetings.detail.notes.vy.draftExistsWarn') });
          return;
        }
        if (
          outcome.reason === 'already-copied' ||
          outcome.reason === 'summary-source-changed' ||
          outcome.reason === 'summary-template-changed' ||
          outcome.reason === 'summary-result-unavailable'
        ) {
          setEnhanceRunId(null);
        }
        setVyFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
      setEnhanceRunId(null);

      let refreshFailed = false;
      try {
        const refreshed = await onCopiedToDraft();
        if (
          refreshed === null ||
          refreshed === false ||
          (typeof refreshed === 'object' &&
            refreshed !== null &&
            'isError' in refreshed &&
            (refreshed as { isError?: unknown }).isError === true)
        ) {
          refreshFailed = true;
        }
      } catch {
        refreshFailed = true;
      }

      if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
      if (refreshFailed) {
        setVyFeedback({
          tone: 'warn',
          text: `${t('meetings.detail.notes.vy.copiedSuccess')} ${t('meetings.detail.loadError')}`,
        });
      } else {
        setVyFeedback({ tone: 'info', text: t('meetings.detail.notes.vy.copiedSuccess') });
      }
    } finally {
      releaseAction(actionId, () => setCopyingPreview(false));
    }
  }

  const notesErrorReason = notesQuery.isError ? (notesQuery.error?.reason ?? null) : null;
  const summaryStatusErrorReason = summaryStatusQuery.isError
    ? (summaryStatusQuery.error?.reason ?? null)
    : null;
  const previewErrorReason = previewQuery.isError ? (previewQuery.error?.reason ?? null) : null;
  const preview = previewQuery.isError ? null : (previewQuery.data ?? null);

  if (
    isFailClosedNotesQueryReason(notesErrorReason) ||
    isFailClosedNotesQueryReason(summaryStatusErrorReason) ||
    isFailClosedNotesQueryReason(previewErrorReason)
  ) {
    return null;
  }

  const notesIsStaleSession = notesQuery.isError && isStaleSessionQueryError(notesQuery.error);
  const showNotesError = notesQuery.isError && !notesIsStaleSession && !isReadOnly;
  const summaryStatusIsStaleSession =
    summaryStatusQuery.isError && isStaleSessionQueryError(summaryStatusQuery.error);
  const showSummaryStatusError =
    aiEnabled &&
    hasTranscript &&
    !isReadOnly &&
    summaryStatusQuery.isError &&
    !summaryStatusIsStaleSession &&
    !isFailClosedNotesQueryReason(summaryStatusErrorReason);
  const previewIsStaleSession =
    previewQuery.isError && isStaleSessionQueryError(previewQuery.error);
  const showPreviewError =
    previewQuery.isError &&
    !previewIsStaleSession &&
    !isFailClosedNotesQueryReason(previewErrorReason);

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.notes.heading')}</SectionHeading>
        <Badge
          label={t('meetings.detail.notes.charCount', {
            count: String(codePointCount),
            max: String(NOTES_BODY_MAX),
          })}
          tone={overLimit ? 'danger' : 'info'}
        />
      </View>

      <Body tone="muted">{t('meetings.detail.notes.privateHint')}</Body>

      {isReadOnly ? (
        <Body tone="muted">{t('meetings.detail.notes.offlineNote')}</Body>
      ) : null}

      {notesQuery.isPending && !isReadOnly && hasLiveDetail ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.notes.loading')} />
          <Body tone="muted">{t('meetings.detail.notes.loading')}</Body>
        </View>
      ) : showNotesError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {notesErrorReason
                  ? formatOutcomeError({
                      reason: notesErrorReason,
                      retryAfterSeconds: notesQuery.error?.retryAfterSeconds,
                    })
                  : t('meetings.detail.notes.loadError')}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.detail.notes.retry')}
            busy={retryingNotes}
            disabled={anyBusy || isReadOnly || !hasLiveDetail}
            onPress={() => void handleRetryNotes()}
          />
        </View>
      ) : notesIsStaleSession && !isReadOnly ? null : (
        <View style={{ gap: 10 }}>
          <TextInput
            accessibilityLabel={t('meetings.detail.notes.inputLabel')}
            multiline
            value={text}
            onChangeText={(next) => {
              setDraft((prev) => editMeetingNotes(prev, next, loadedUpdatedAt));
              setEnhanceRunId(null);
              if (!withinNotesLimit(next)) {
                setSaveFeedback({ tone: 'danger', text: t('meetings.detail.notes.error.tooLong') });
              } else if (saveFeedback) {
                setSaveFeedback(null);
              }
            }}
            maxLength={NOTES_BODY_MAX * 2}
            editable={
              !isReadOnly &&
              hasActiveBoundSession &&
              !anyBusy &&
              !staleConflict &&
              hasLiveDetail &&
              !notesQuery.isError
            }
            placeholder={t('meetings.detail.notes.placeholder')}
            placeholderTextColor={palette.muted}
            textAlignVertical="top"
            style={[
              styles.input,
              {
                minHeight: 120,
                borderColor: overLimit || staleConflict ? palette.danger : palette.border,
                color: palette.text,
                backgroundColor: palette.background,
                opacity: isReadOnly || staleConflict ? 0.65 : 1,
              },
            ]}
          />

          {bookmarks.length > 0 ? (
            <View
              style={[
                styles.card,
                {
                  borderColor: palette.border,
                  backgroundColor: palette.background,
                  padding: 12,
                  gap: 8,
                },
              ]}
            >
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.detail.notes.bookmarksHeading')}
              </Text>
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {bookmarks.map((bookmark) => {
                  const safeSnippet = sanitizeHermesDisplayLine(bookmark.snippet);
                  const canSeekBookmark = canTapSeek && isValidSeekSeconds(bookmark.seconds);
                  return (
                    <Pressable
                      key={bookmark.key}
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.notes.seekBookmarkA11y', {
                        time: bookmark.label,
                      })}
                      accessibilityState={{ disabled: !canSeekBookmark }}
                      disabled={!canSeekBookmark}
                      onPress={() => {
                        if (canSeekBookmark && onSeekTo && isValidSeekSeconds(bookmark.seconds)) {
                          onSeekTo(bookmark.seconds);
                        }
                      }}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        paddingHorizontal: 12,
                        paddingVertical: 8,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: canSeekBookmark ? palette.primary : palette.border,
                        backgroundColor: canSeekBookmark ? palette.badgeBg : palette.surface,
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 6,
                        maxWidth: '100%',
                        opacity: canSeekBookmark ? 1 : 0.55,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 13,
                          fontWeight: '700',
                          fontVariant: ['tabular-nums'],
                          color: canSeekBookmark ? palette.badgeText : palette.muted,
                        }}
                      >
                        {bookmark.label}
                      </Text>
                      {safeSnippet.length > 0 ? (
                        <Text
                          numberOfLines={1}
                          style={{
                            fontSize: 13,
                            color: canSeekBookmark ? palette.text : palette.muted,
                            flexShrink: 1,
                          }}
                        >
                          {safeSnippet}
                        </Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </View>
              {!canTapSeek ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.detail.notes.bookmarksAudioUnavailable')}
                </Text>
              ) : null}
            </View>
          ) : null}

          {saveFeedback ? (
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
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

          {staleConflict ? (
            <SecondaryButton
              label={t('meetings.detail.notes.reloadLatest')}
              accessibilityLabel={t('meetings.detail.notes.reloadA11y')}
              busy={reloadingNotes}
              disabled={anyBusy || isReadOnly || !hasLiveDetail}
              onPress={() => void handleReloadLatestNotes()}
            />
          ) : null}

          {!isReadOnly ? (
            <View style={styles.actionsRow}>
              <SecondaryButton
                label={
                  saving
                    ? t('meetings.detail.notes.saving')
                    : willClearNotes
                      ? t('meetings.detail.notes.clearButton')
                      : t('meetings.detail.notes.saveButton')
                }
                accessibilityLabel={
                  willClearNotes
                    ? t('meetings.detail.notes.clearA11y')
                    : t('meetings.detail.notes.saveA11y')
                }
                busy={saving}
                disabled={actionsDisabled || anyBusy || !dirty || overLimit || staleConflict}
                onPress={() => void handleSaveNotes()}
              />

              {aiEnabled && hasTranscript && summaryEnabled ? (
                <PrimaryButton
                  label={
                    enhancing
                      ? t('meetings.detail.notes.vy.enhancing')
                      : t('meetings.detail.notes.vy.enhanceButton')
                  }
                  accessibilityLabel={t('meetings.detail.notes.vy.enhanceA11y')}
                  busy={enhancing}
                  disabled={!canRunEnhance || anyBusy}
                  onPress={() => void handleEnhanceWithVy()}
                />
              ) : null}
            </View>
          ) : null}

          {!aiEnabled ? (
            <Body tone="muted">{t('meetings.detail.notes.vy.aiOffHint')}</Body>
          ) : !hasTranscript ? (
            <Body tone="muted">{t('meetings.detail.notes.vy.noTranscriptHint')}</Body>
          ) : showSummaryStatusError ? (
            <View style={{ gap: 8 }}>
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger">
                  <Body tone="danger">
                    {summaryStatusErrorReason
                      ? formatOutcomeError({
                          reason: summaryStatusErrorReason,
                          retryAfterSeconds: summaryStatusQuery.error?.retryAfterSeconds,
                        })
                      : t('meetings.detail.loadError')}
                  </Body>
                </Banner>
              </View>
              <SecondaryButton
                label={t('meetings.detail.notes.retry')}
                busy={retryingSummaryStatus}
                disabled={anyBusy || isReadOnly || !hasLiveDetail || !aiEnabled}
                onPress={() => void handleRetrySummaryStatus()}
              />
            </View>
          ) : summaryStatus && !summaryStatus.enabled ? (
            <Body tone="muted">{t(mapVySummaryStatusReasonKey(summaryStatus.reason))}</Body>
          ) : summaryEnabled ? (
            <Body tone="muted">
              {dirty
                ? t('meetings.detail.notes.vy.saveFirstHint')
                : savedBody.trim().length === 0
                  ? t('meetings.detail.notes.vy.emptyNotesHint')
                  : t('meetings.detail.notes.vy.enhanceHint')}
            </Body>
          ) : null}

          {vyFeedback ? (
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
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

          {enhanceRunId !== null ? (
            <View
              style={[
                styles.card,
                {
                  borderColor: palette.warning,
                  backgroundColor: palette.background,
                  padding: 12,
                  gap: 10,
                },
              ]}
            >
              <View style={styles.row}>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {t('meetings.detail.notes.vy.previewHeading')}
                </Text>
                <Badge label={t('meetings.detail.notes.vy.taintedBadge')} tone="warn" />
              </View>

              <Banner tone="warn">
                <Body tone="warning">{t('meetings.detail.notes.vy.taintedBanner')}</Body>
              </Banner>

              {previewQuery.isPending ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator
                    accessibilityLabel={t('meetings.detail.notes.vy.previewLoading')}
                  />
                  <Body tone="muted">{t('meetings.detail.notes.vy.previewLoading')}</Body>
                </View>
              ) : showPreviewError ? (
                <View style={{ gap: 8 }}>
                  <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Banner tone="danger">
                      <Body tone="danger">
                        {previewErrorReason
                          ? formatOutcomeError({
                              reason: previewErrorReason,
                              retryAfterSeconds: previewQuery.error?.retryAfterSeconds,
                            })
                          : t('meetings.detail.notes.vy.previewError')}
                      </Body>
                    </Banner>
                  </View>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.detail.notes.retry')}
                      busy={retryingPreview}
                      disabled={anyBusy || isReadOnly || !hasLiveDetail || !aiEnabled}
                      onPress={() => void handleRetryPreview()}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.notes.vy.dismissPreview')}
                      accessibilityLabel={t('meetings.detail.notes.vy.dismissA11y')}
                      disabled={anyBusy}
                      onPress={() => {
                        if (!anyBusy && activeActionIdRef.current === null) {
                          setEnhanceRunId(null);
                        }
                      }}
                    />
                  </View>
                </View>
              ) : previewIsStaleSession ? null : preview ? (
                <View style={{ gap: 10 }}>
                  {preview.enhanced.sections.map((section, sectionIdx) => {
                    const rawHeading = resolveEnhancedSectionHeading(
                      section.key,
                      preview.template,
                      minutesTemplate,
                    );
                    const heading = rawHeading ? sanitizeHermesDisplayLine(rawHeading) : '';
                    return (
                      <View key={`${section.key ?? 'all'}-${sectionIdx}`} style={{ gap: 6 }}>
                        {heading.length > 0 ? (
                          <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                            {heading}
                          </Text>
                        ) : null}
                        {section.lines.map((line, lineIdx) => {
                          const safeLineText = sanitizeHermesDisplayLine(line.text);
                          const hasValidLineSeconds = isValidSeekSeconds(line.seconds);
                          const clockLabel = hasValidLineSeconds
                            ? formatTranscriptClock(line.seconds)
                            : null;
                          const inlineStamps = parseNoteTimestamps(safeLineText).filter(
                            (
                              part,
                            ): part is Extract<
                              ReturnType<typeof parseNoteTimestamps>[number],
                              { kind: 'timestamp' }
                            > => part.kind === 'timestamp' && isValidSeekSeconds(part.seconds),
                          );
                          return (
                            <View
                              key={`${sectionIdx}-${lineIdx}`}
                              style={{
                                borderWidth: 1,
                                borderStyle: line.own ? 'solid' : 'dashed',
                                borderColor: line.own ? palette.border : palette.primary,
                                backgroundColor: line.own ? palette.surface : palette.background,
                                borderRadius: 8,
                                padding: 10,
                                gap: 6,
                              }}
                            >
                              <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                                <Badge
                                  label={
                                    line.own
                                      ? t('meetings.detail.notes.vy.ownBadge')
                                      : t('meetings.detail.notes.vy.addedBadge')
                                  }
                                  tone={line.own ? 'info' : 'warn'}
                                />
                                {!line.own && clockLabel && hasValidLineSeconds ? (
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={t('meetings.detail.notes.vy.seekLineA11y', {
                                      time: clockLabel,
                                    })}
                                    accessibilityState={{ disabled: !canTapSeek }}
                                    disabled={!canTapSeek}
                                    onPress={() => {
                                      if (
                                        canTapSeek &&
                                        onSeekTo &&
                                        isValidSeekSeconds(line.seconds)
                                      ) {
                                        onSeekTo(line.seconds);
                                      }
                                    }}
                                    style={{
                                      minHeight: 48,
                                      minWidth: 48,
                                      paddingHorizontal: 10,
                                      borderRadius: 8,
                                      borderWidth: 1,
                                      borderColor: canTapSeek ? palette.primary : palette.border,
                                      backgroundColor: palette.badgeBg,
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      opacity: canTapSeek ? 1 : 0.55,
                                    }}
                                  >
                                    <Text
                                      style={{
                                        fontSize: 13,
                                        fontWeight: '700',
                                        fontVariant: ['tabular-nums'],
                                        color: palette.badgeText,
                                      }}
                                    >
                                      {clockLabel}
                                    </Text>
                                  </Pressable>
                                ) : null}
                              </View>

                              {safeLineText.length > 0 ? (
                                <Text
                                  style={[
                                    styles.body,
                                    {
                                      color: palette.text,
                                      fontStyle: line.own ? 'normal' : 'italic',
                                    },
                                  ]}
                                >
                                  {safeLineText}
                                </Text>
                              ) : null}

                              {inlineStamps.length > 0 ? (
                                <View style={styles.actionsRow}>
                                  {inlineStamps.map((stamp, stampIdx) => {
                                    const canSeekStamp =
                                      canTapSeek && isValidSeekSeconds(stamp.seconds);
                                    return (
                                      <Pressable
                                        key={`${sectionIdx}-${lineIdx}-st-${stampIdx}`}
                                        accessibilityRole="button"
                                        accessibilityLabel={t(
                                          'meetings.detail.notes.seekBookmarkA11y',
                                          { time: stamp.label },
                                        )}
                                        accessibilityState={{ disabled: !canSeekStamp }}
                                        disabled={!canSeekStamp}
                                        onPress={() => {
                                          if (
                                            canSeekStamp &&
                                            onSeekTo &&
                                            isValidSeekSeconds(stamp.seconds)
                                          ) {
                                            onSeekTo(stamp.seconds);
                                          }
                                        }}
                                        style={{
                                          minHeight: 48,
                                          minWidth: 48,
                                          paddingHorizontal: 10,
                                          borderRadius: 8,
                                          borderWidth: 1,
                                          borderColor: canSeekStamp
                                            ? palette.primary
                                            : palette.border,
                                          backgroundColor: palette.badgeBg,
                                          alignItems: 'center',
                                          justifyContent: 'center',
                                          opacity: canSeekStamp ? 1 : 0.55,
                                        }}
                                      >
                                        <Text
                                          style={{
                                            fontSize: 13,
                                            fontWeight: '700',
                                            fontVariant: ['tabular-nums'],
                                            color: palette.badgeText,
                                          }}
                                        >
                                          {stamp.label}
                                        </Text>
                                      </Pressable>
                                    );
                                  })}
                                </View>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    );
                  })}

                  {typeof preview.dropped === 'number' &&
                  Number.isFinite(preview.dropped) &&
                  preview.dropped > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.notes.vy.droppedNotice', {
                        count: String(Math.floor(preview.dropped)),
                      })}
                    </Text>
                  ) : null}

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.detail.notes.vy.copyReplacesHint')}
                  </Text>

                  <View style={styles.actionsRow}>
                    <PrimaryButton
                      label={
                        copyingPreview
                          ? t('meetings.detail.notes.vy.copying')
                          : t('meetings.detail.notes.vy.copyButton')
                      }
                      accessibilityLabel={t('meetings.detail.notes.vy.copyA11y')}
                      busy={copyingPreview}
                      disabled={anyBusy || isReadOnly || !hasLiveDetail}
                      onPress={() => void handleCopyPreviewToDraft()}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.notes.vy.dismissPreview')}
                      accessibilityLabel={t('meetings.detail.notes.vy.dismissA11y')}
                      disabled={anyBusy}
                      onPress={() => {
                        if (!anyBusy && activeActionIdRef.current === null) {
                          setEnhanceRunId(null);
                        }
                      }}
                    />
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
