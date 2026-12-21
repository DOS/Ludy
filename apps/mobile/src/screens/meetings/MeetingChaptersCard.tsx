// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting chapters card ("Mục lục cuộc họp"): published/draft chapter list with audio + transcript
// jump, recorder-only manual editor (add/edit/delete/reorder with basedOn optimistic locking), Vy auto-chapters
// tainted preview requiring explicit human tap to copy, and AI draft review confirmation (issue #9658, Refs #4889).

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
import {
  buildChapterAnchorOptions,
  buildChaptersSavePayload,
  canEditMeetingChapters,
  canRunVyChapters,
  canViewMeetingChapters,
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

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const vyActingRef = useRef(false);
  const actionSeqRef = useRef(0);
  const vyActionSeqRef = useRef(0);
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

  function resetTransientState() {
    actionSeqRef.current += 1;
    vyActionSeqRef.current += 1;
    actingRef.current = false;
    vyActingRef.current = false;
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
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      vyActingRef.current = false;
      actionSeqRef.current += 1;
      vyActionSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    lastEpochRef.current = meetingsCache.epoch();
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    lastEpochRef.current = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== lastEpochRef.current;
      lastEpochRef.current = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid) {
        resetTransientState();
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    if (!aiEnabled || isReadOnly) {
      // Bump vyActionSeqRef so any in-flight Vy run/copy drops its late result without aborting manual actions.
      vyActionSeqRef.current += 1;
      if (vyActingRef.current) {
        vyActingRef.current = false;
        actingRef.current = false;
      }
      setVyReadyRunId(null);
      setVyFeedback(null);
      setRunningVy(false);
      setCopyingVy(false);
    }
  }, [aiEnabled, isReadOnly]);

  const canView = canViewMeetingChapters({ role });
  const canEdit = canEditMeetingChapters({ isRecorder, role, isReadOnly });

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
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
        (bound !== null && bound !== userId))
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
    if (outcome.reason === 'summary-busy' && outcome.retryAfterSeconds) {
      return t('meetings.detail.vy.error.busyWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const chaptersQueryKey = useMemo(
    () => ['meetings', 'chapters', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.chapters.get` is an audited sensitive read: keep staleTime long and disable focus refetch.
  const chaptersQuery = useQuery<MeetingChapters, QueryReasonError>({
    queryKey: chaptersQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      let kernelErrorReportedForEpoch = false;
      const outcome = await loadMeetingChapters(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!isSameTenantEpoch(activeScope, startEpoch)) return;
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
    enabled: canView && !isReadOnly && hasLiveDetail,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const chaptersStatusQueryKey = useMemo(
    () => ['meetings', 'chapters-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const chaptersStatusQuery = useQuery<MeetingChaptersStatus, QueryReasonError>({
    queryKey: chaptersStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
      let kernelErrorReportedForEpoch = false;
      const outcome = await loadMeetingChaptersStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!isSameTenantEpoch(activeScope, startEpoch)) return;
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
    enabled: canEdit && aiEnabled && !isReadOnly && hasLiveDetail,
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
      const stillSameActiveTenant =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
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
      onScopeRevokedRef.current();
    } else if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      notFoundErrRef.current = matchedNotFound;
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
    if (isReadOnly || !hasLiveDetail) {
      return null;
    }
    if (chaptersQuery.isPending) {
      return null;
    }
    const errReason = chaptersQuery.error?.reason;
    if (errReason === 'module-disabled' || errReason === 'auth' || errReason === 'not-found') {
      return null;
    }
    if (!chaptersQuery.isError && visible.published.length === 0) {
      return null;
    }
  }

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
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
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
    if (!mountedRef.current || actingRef.current || anyBusy || isReadOnly) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = scopeRef.current;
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
            onScopeRevokedRef.current();
          }
          return;
        }
        if (err?.reason === 'not-found') {
          if (scopeMatches && epochMatches && notFoundErrRef.current !== err) {
            notFoundErrRef.current = err;
            onMeetingNotFoundRef.current();
          }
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
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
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

      void qc.invalidateQueries({ queryKey: chaptersStatusQueryKey, exact: true });

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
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
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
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
          const clock = formatTranscriptClock(chapter.startSeconds) ?? '00:00';
          return (
            <Pressable
              key={`${prefix}-${chapter.id}`}
              accessibilityRole="button"
              accessibilityLabel={t('meetings.detail.chapters.jumpA11y', {
                title: chapter.title,
                time: clock,
              })}
              onPress={() => onJumpToChapter(chapter.startSeconds)}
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
              }}
            >
              <Badge label={clock} tone="info" />
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {chapter.title}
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
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.chapters.offlineNote')}</Body>
        </Banner>
      ) : chaptersQuery.isPending && hasLiveDetail ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.chapters.loading')} />
          <Body tone="muted">{t('meetings.detail.chapters.loading')}</Body>
        </View>
      ) : chaptersQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {chaptersQuery.error.reason
                ? formatOutcomeError({
                    reason: chaptersQuery.error.reason,
                    retryAfterSeconds: chaptersQuery.error.retryAfterSeconds ?? null,
                  })
                : t('meetings.detail.chapters.loadError')}
            </Body>
          </Banner>
          <SecondaryButton
            label={t('meetings.detail.chapters.retry')}
            disabled={anyBusy}
            onPress={() => void chaptersQuery.refetch()}
          />
        </View>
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
                                    return (
                                      <Pressable
                                        key={`${row.key}-anc-${option.second}`}
                                        accessibilityRole="button"
                                        accessibilityLabel={option.label}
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
                                          {option.label}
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
                    <Banner tone="warn">
                      <Body tone="warning">{t(safeMeetingErrorKey(saveCheck.reason))}</Body>
                    </Banner>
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
                <Banner tone="danger">
                  <Body tone="danger">{t('meetings.detail.chapters.staleConflict')}</Body>
                  <SecondaryButton
                    label={t('meetings.detail.chapters.reloadLatest')}
                    accessibilityLabel={t('meetings.detail.chapters.reloadA11y')}
                    busy={reloading}
                    disabled={anyBusy}
                    onPress={() => void handleReloadLatestChapters()}
                  />
                </Banner>
              ) : null}

              {saveFeedback ? (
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
                ) : chaptersStatusQuery.isPending && canEdit && !isReadOnly && hasLiveDetail ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator accessibilityLabel={t('meetings.detail.vy.checking')} />
                    <Body tone="muted">{t('meetings.detail.vy.checking')}</Body>
                  </View>
                ) : chaptersStatusQuery.isError && !isReadOnly && hasLiveDetail ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger">
                      <Body tone="danger">
                        {chaptersStatusQuery.error.reason
                          ? formatOutcomeError({
                              reason: chaptersStatusQuery.error.reason,
                              retryAfterSeconds: chaptersStatusQuery.error.retryAfterSeconds ?? null,
                            })
                          : t('meetings.detail.chapters.vy.codes.default')}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.detail.chapters.retry')}
                      disabled={anyBusy || isReadOnly || !hasLiveDetail}
                      onPress={() => void chaptersStatusQuery.refetch()}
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
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
