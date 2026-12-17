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
};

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
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [draft, setDraft] = useState<MeetingNotesDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [reloadingNotes, setReloadingNotes] = useState(false);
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

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    actingRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setDraft(null);
    setSaving(false);
    setReloadingNotes(false);
    setStaleConflict(false);
    setSaveFeedback(null);
    setEnhancing(false);
    setEnhanceRunId(null);
    setCopyingPreview(false);
    setVyFeedback(null);
  }, [currentScope]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid && mountedRef.current) {
        setEnhanceRunId(null);
        setStaleConflict(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const canView = canViewMeetingNotes({ isRecorder, role });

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

  function formatOutcomeError(outcome: {
    reason: MeetingActionFailureReason;
    retryAfterSeconds?: number | null;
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

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.notes.get` is an audited sensitive read: keep staleTime long and disable focus refetch.
  const notesQuery = useQuery<MeetingNotes, QueryReasonError>({
    queryKey: notesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const summaryStatusQueryKey = useMemo(
    () => ['meetings', 'summary-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const summaryStatusQuery = useQuery<MeetingSummaryStatus, QueryReasonError>({
    queryKey: summaryStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingSummaryStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, isRecorder, role, aiEnabled },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canView && aiEnabled && !isReadOnly && hasLiveDetail,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const previewQueryKey = useMemo(
    () =>
      [
        'meetings',
        'notes-enhance-preview',
        serverUrl,
        orgSlug,
        userId ?? '',
        meetingId,
        enhanceRunId ?? '',
      ] as const,
    [serverUrl, orgSlug, userId, meetingId, enhanceRunId],
  );

  // `meetings.notes.preview` is an audited sensitive read: fetch once per finished runId.
  const previewQuery = useQuery<MeetingNotesPreview, QueryReasonError>({
    queryKey: previewQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const runId = enhanceRunId;
      if (!runId) {
        throw Object.assign(new Error('invalid-input'), { reason: 'invalid-input' as const });
      }
      const outcome = await loadMeetingNotesEnhancePreview(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, runId, isRecorder, role, aiEnabled },
      );

      if (signal.aborted || !isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canView && aiEnabled && !isReadOnly && hasLiveDetail && enhanceRunId !== null,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const errors = [notesQuery.error, summaryStatusQuery.error, previewQuery.error];
    let matchedRevoked: Error | null = null;
    let matchedNotFound: Error | null = null;
    for (const err of errors) {
      if (!err) continue;
      if (!matchedRevoked && (err.reason === 'module-disabled' || err.reason === 'auth')) {
        matchedRevoked = err;
      }
      if (!matchedNotFound && err.reason === 'not-found') {
        matchedNotFound = err;
      }
    }
    if (matchedRevoked && matchedRevoked !== revokedErrRef.current) {
      revokedErrRef.current = matchedRevoked;
      onScopeRevoked();
    } else if (!matchedRevoked) {
      revokedErrRef.current = null;
    }
    if (matchedNotFound && matchedNotFound !== notFoundErrRef.current) {
      notFoundErrRef.current = matchedNotFound;
      onMeetingNotFound();
    } else if (!matchedNotFound) {
      notFoundErrRef.current = null;
    }
  }, [
    notesQuery.error,
    summaryStatusQuery.error,
    previewQuery.error,
    onScopeRevoked,
    onMeetingNotFound,
  ]);

  useEffect(() => {
    if (!aiEnabled || isReadOnly) {
      setEnhanceRunId(null);
    }
  }, [aiEnabled, isReadOnly]);

  const savedBody = notesQuery.data?.body ?? '';
  const loadedUpdatedAt = notesQuery.data?.updatedAt ?? null;
  const text = draft?.text ?? savedBody;
  const dirty = draft !== null && draft.text.trim() !== savedBody.trim();
  const codePointCount = useMemo(() => countNoteCodePoints(text), [text]);
  const overLimit = codePointCount > NOTES_BODY_MAX;
  const bookmarks = useMemo(() => extractNoteBookmarks(text), [text]);

  if (!canView) {
    return null;
  }

  const anyBusy = saving || reloadingNotes || enhancing || copyingPreview;
  const actionsDisabled =
    isReadOnly || isDetailPending || !hasLiveDetail || notesQuery.isPending || notesQuery.isError;
  const summaryStatus = summaryStatusQuery.data ?? null;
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
    if (actingRef.current || anyBusy || actionsDisabled || !dirty || overLimit || staleConflict) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const sentText = text;
    const basedOn = draft ? draft.basedOn : loadedUpdatedAt;

    actingRef.current = true;
    setSaving(true);
    setSaveFeedback(null);

    try {
      const outcome = await saveMeetingNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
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
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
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

      if (isSameTenantSessionEpoch(startEpoch)) {
        qc.setQueryData<MeetingNotes>(notesQueryKey, {
          meetingId,
          body: outcome.value.saved ? sentText.trim() : '',
          updatedAt: outcome.value.updatedAt,
        });
      }

      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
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
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    }
  }

  async function handleReloadLatestNotes() {
    if (actingRef.current || anyBusy || isReadOnly) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    actingRef.current = true;
    setReloadingNotes(true);

    try {
      const refreshed = await notesQuery.refetch();
      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      if (refreshed.isError) {
        setSaveFeedback({ tone: 'danger', text: t('meetings.detail.notes.loadError') });
        return;
      }
      setDraft(null);
      setStaleConflict(false);
      setEnhanceRunId(null);
      setVyFeedback(null);
      setSaveFeedback(null);
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setReloadingNotes(false);
        }
      }
    }
  }

  async function handleEnhanceWithVy() {
    if (actingRef.current || anyBusy || !canRunEnhance) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    actingRef.current = true;
    setEnhancing(true);
    setVyFeedback(null);
    setEnhanceRunId(null);

    try {
      const outcome = await enhanceMeetingNotesWithVy(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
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

      if (isSameTenantSessionEpoch(startEpoch)) {
        void qc.invalidateQueries({ queryKey: summaryStatusQueryKey, exact: true });
      }

      if (!isSameTenantEpoch(activeScope, startEpoch)) return;

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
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
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setEnhancing(false);
        }
      }
    }
  }

  async function handleCopyPreviewToDraft() {
    if (actingRef.current || anyBusy || !enhanceRunId || isReadOnly || !aiEnabled) return;
    const targetRunId = enhanceRunId;
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    actingRef.current = true;
    setCopyingPreview(true);
    setVyFeedback(null);

    try {
      const outcome = await copyMeetingVySummaryToDraft(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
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
        if (!isSameTenantEpoch(activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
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

      if (isSameTenantSessionEpoch(startEpoch)) {
        await onCopiedToDraft();
      }

      if (!isSameTenantEpoch(activeScope, startEpoch)) return;
      setEnhanceRunId(null);
      setVyFeedback({ tone: 'info', text: t('meetings.detail.notes.vy.copiedSuccess') });
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setCopyingPreview(false);
        }
      }
    }
  }

  const notesErrorReason = notesQuery.isError ? (notesQuery.error?.reason ?? null) : null;
  const preview = previewQuery.data ?? null;

  if (
    notesErrorReason === 'module-disabled' ||
    notesErrorReason === 'auth' ||
    notesErrorReason === 'not-found'
  ) {
    return null;
  }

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
      ) : notesQuery.isError &&
        !isReadOnly &&
        notesErrorReason !== 'module-disabled' &&
        notesErrorReason !== 'auth' &&
        notesErrorReason !== 'not-found' ? (
        <View style={{ gap: 8 }}>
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
          <SecondaryButton
            label={t('meetings.detail.notes.retry')}
            onPress={() => void notesQuery.refetch()}
          />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <TextInput
            accessibilityLabel={t('meetings.detail.notes.inputLabel')}
            multiline
            value={text}
            onChangeText={(next) => {
              if (!withinNotesLimit(next)) {
                setSaveFeedback({ tone: 'danger', text: t('meetings.detail.notes.error.tooLong') });
                return;
              }
              setDraft((prev) => editMeetingNotes(prev, next, loadedUpdatedAt));
              if (saveFeedback) setSaveFeedback(null);
            }}
            maxLength={NOTES_BODY_MAX * 2}
            editable={!isReadOnly && !anyBusy && !staleConflict && hasLiveDetail && !notesQuery.isError}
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
                {bookmarks.map((bookmark) => (
                  <Pressable
                    key={bookmark.key}
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.notes.seekBookmarkA11y', {
                      time: bookmark.label,
                    })}
                    accessibilityState={{ disabled: !canTapSeek }}
                    disabled={!canTapSeek}
                    onPress={() => {
                      if (canTapSeek && onSeekTo) {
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
                      borderColor: canTapSeek ? palette.primary : palette.border,
                      backgroundColor: canTapSeek ? palette.badgeBg : palette.surface,
                      flexDirection: 'row',
                      alignItems: 'center',
                      gap: 6,
                      maxWidth: '100%',
                      opacity: canTapSeek ? 1 : 0.55,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '700',
                        fontVariant: ['tabular-nums'],
                        color: canTapSeek ? palette.badgeText : palette.muted,
                      }}
                    >
                      {bookmark.label}
                    </Text>
                    {bookmark.snippet.length > 0 ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 13,
                          color: canTapSeek ? palette.text : palette.muted,
                          flexShrink: 1,
                        }}
                      >
                        {bookmark.snippet}
                      </Text>
                    ) : null}
                  </Pressable>
                ))}
              </View>
              {!canTapSeek ? (
                <Text style={[styles.meta, { color: palette.muted }]}>
                  {t('meetings.detail.notes.bookmarksAudioUnavailable')}
                </Text>
              ) : null}
            </View>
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

          {staleConflict ? (
            <SecondaryButton
              label={t('meetings.detail.notes.reloadLatest')}
              accessibilityLabel={t('meetings.detail.notes.reloadA11y')}
              busy={reloadingNotes}
              disabled={anyBusy || isReadOnly}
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
              ) : previewQuery.isError ? (
                <View style={{ gap: 8 }}>
                  <Banner tone="danger">
                    <Body tone="danger">
                      {previewQuery.error?.reason
                        ? formatOutcomeError({
                            reason: previewQuery.error.reason,
                            retryAfterSeconds: previewQuery.error.retryAfterSeconds,
                          })
                        : t('meetings.detail.notes.vy.previewError')}
                    </Body>
                  </Banner>
                  <SecondaryButton
                    label={t('meetings.detail.notes.vy.dismissPreview')}
                    accessibilityLabel={t('meetings.detail.notes.vy.dismissA11y')}
                    onPress={() => setEnhanceRunId(null)}
                  />
                </View>
              ) : preview ? (
                <View style={{ gap: 10 }}>
                  {preview.enhanced.sections.map((section, sectionIdx) => {
                    const heading = resolveEnhancedSectionHeading(
                      section.key,
                      preview.template,
                      minutesTemplate,
                    );
                    return (
                      <View key={`${section.key ?? 'all'}-${sectionIdx}`} style={{ gap: 6 }}>
                        {heading ? (
                          <Text style={[styles.meta, { color: palette.muted, fontWeight: '700' }]}>
                            {heading}
                          </Text>
                        ) : null}
                        {section.lines.map((line, lineIdx) => {
                          const clockLabel = formatTranscriptClock(line.seconds);
                          const inlineStamps = parseNoteTimestamps(line.text).filter(
                            (part) => part.kind === 'timestamp',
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
                                {!line.own && clockLabel && line.seconds !== null ? (
                                  <Pressable
                                    accessibilityRole="button"
                                    accessibilityLabel={t('meetings.detail.notes.vy.seekLineA11y', {
                                      time: clockLabel,
                                    })}
                                    accessibilityState={{ disabled: !canTapSeek }}
                                    disabled={!canTapSeek}
                                    onPress={() => {
                                      if (canTapSeek && onSeekTo && line.seconds !== null) {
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

                              <Text
                                style={[
                                  styles.body,
                                  {
                                    color: palette.text,
                                    fontStyle: line.own ? 'normal' : 'italic',
                                  },
                                ]}
                              >
                                {line.text}
                              </Text>

                              {inlineStamps.length > 0 ? (
                                <View style={styles.actionsRow}>
                                  {inlineStamps.map((stamp, stampIdx) => (
                                    <Pressable
                                      key={`${sectionIdx}-${lineIdx}-st-${stampIdx}`}
                                      accessibilityRole="button"
                                      accessibilityLabel={t(
                                        'meetings.detail.notes.seekBookmarkA11y',
                                        { time: stamp.label },
                                      )}
                                      accessibilityState={{ disabled: !canTapSeek }}
                                      disabled={!canTapSeek}
                                      onPress={() => {
                                        if (canTapSeek && onSeekTo) {
                                          onSeekTo(stamp.seconds);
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
                                        {stamp.label}
                                      </Text>
                                    </Pressable>
                                  ))}
                                </View>
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    );
                  })}

                  {preview.dropped > 0 ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.notes.vy.droppedNotice', {
                        count: String(preview.dropped),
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
                      disabled={anyBusy || isReadOnly}
                      onPress={() => void handleCopyPreviewToDraft()}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.notes.vy.dismissPreview')}
                      accessibilityLabel={t('meetings.detail.notes.vy.dismissA11y')}
                      disabled={anyBusy}
                      onPress={() => setEnhanceRunId(null)}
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
