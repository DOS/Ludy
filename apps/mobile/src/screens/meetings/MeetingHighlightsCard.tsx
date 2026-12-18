// SPDX-License-Identifier: AGPL-3.0-only
// Mobile meeting highlights/bookmarks card ("Đoạn nổi bật"): displays saved anchor-only highlights
// resolved against the caller's already-loaded transcript rows, with 1-tap timestamp jump (audio +
// transcript), 1-tap copy lines, and confirmed ownership-checked removal (issue #9687, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingHighlights,
  removeMeetingHighlight,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canRemoveMeetingHighlight,
  canViewMeetingHighlights,
  copyHighlightText,
  countOwnHighlights,
  formatHighlightRangeLabel,
  HIGHLIGHT_PREVIEW_LINES_MAX,
  HIGHLIGHTS_PER_MEMBER_MAX,
  linesOf,
  type MeetingHighlight,
  type MeetingHighlights,
} from './highlights.ts';
import { safeMeetingErrorKey, type MeetingTranscriptSegment } from './model.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface MeetingHighlightsCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasTranscript: boolean;
  transcriptSegments: readonly MeetingTranscriptSegment[];
  transcriptHasError: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  sharePort: SharePort;
  onJumpToHighlight: (startSeconds: number) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

export function MeetingHighlightsCard(props: MeetingHighlightsCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasTranscript,
    transcriptSegments,
    transcriptHasError,
    isReadOnly,
    hasLiveDetail,
    sharePort,
    onJumpToHighlight,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [removingId, setRemovingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    actingRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    if (copiedTimerRef.current !== null) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
    setRemovingId(null);
    setCopiedId(null);
    setFeedback(null);
  }, [currentScope]);

  const canView = canViewMeetingHighlights({ role });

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
    if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
      return t('meetings.detail.error.rateLimitedWait', {
        seconds: String(outcome.retryAfterSeconds),
      });
    }
    return t(safeMeetingErrorKey(outcome.reason));
  }

  const highlightsQueryKey = useMemo(
    () => ['meetings', 'highlights', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const highlightsQuery = useQuery<MeetingHighlights, QueryReasonError>({
    queryKey: highlightsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingHighlights(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { meetingId, role },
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
    enabled: canView && !isReadOnly && hasLiveDetail && hasTranscript,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = highlightsQuery.error;
    if (err && (err.reason === 'module-disabled' || err.reason === 'auth')) {
      if (err !== revokedErrRef.current) {
        revokedErrRef.current = err;
        onScopeRevoked();
      }
    } else {
      revokedErrRef.current = null;
    }
    if (err && err.reason === 'not-found') {
      if (err !== notFoundErrRef.current) {
        notFoundErrRef.current = err;
        onMeetingNotFound();
      }
    } else {
      notFoundErrRef.current = null;
    }
  }, [highlightsQuery.error, onScopeRevoked, onMeetingNotFound]);

  const highlights = useMemo(
    () => highlightsQuery.data?.highlights ?? [],
    [highlightsQuery.data],
  );
  const safeSegments = useMemo(
    () => (transcriptHasError ? [] : transcriptSegments),
    [transcriptHasError, transcriptSegments],
  );
  const ownCount = useMemo(() => countOwnHighlights(highlights), [highlights]);

  if (!canView || isReadOnly || !hasLiveDetail || !hasTranscript) {
    return null;
  }

  const errorReason = highlightsQuery.isError ? (highlightsQuery.error.reason ?? null) : null;
  if (errorReason === 'module-disabled' || errorReason === 'auth' || errorReason === 'not-found') {
    return null;
  }

  if (highlightsQuery.isPending) {
    return null;
  }

  if (!highlightsQuery.isError && highlights.length === 0) {
    return null;
  }

  async function handleCopyHighlight(item: MeetingHighlight, lines: readonly MeetingTranscriptSegment[]) {
    if (!mountedRef.current || lines.length === 0) return;
    const text = copyHighlightText(lines);
    if (!text) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const result = await copyOrShareQuoteText(text, sharePort, meetingTitle);
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    if (result === 'copied') {
      setCopiedId(item.id);
      setFeedback({ tone: 'info', text: t('meetings.detail.highlights.copiedSuccess') });
      if (copiedTimerRef.current !== null) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setCopiedId((prev) => (prev === item.id ? null : prev));
        }
      }, 2000);
    } else if (result === 'shared') {
      setFeedback({ tone: 'info', text: t('meetings.detail.highlights.sharedSuccess') });
    } else if (result === 'dismissed') {
      setFeedback(null);
    } else {
      setFeedback({ tone: 'danger', text: t('meetings.detail.transcript.quoteCopyFailed') });
    }
  }

  async function handleExecuteRemove(item: MeetingHighlight) {
    if (!mountedRef.current || actingRef.current || isReadOnly) return;
    if (!canRemoveMeetingHighlight({ role, isRecorder, mine: item.mine, isReadOnly })) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    actingRef.current = true;
    setRemovingId(item.id);
    setFeedback(null);

    try {
      const outcome = await removeMeetingHighlight(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          highlightId: item.id,
          role,
          isRecorder,
          mine: item.mine,
        },
      );

      if (!isSameTenantSessionEpoch(startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'highlight-not-found') {
          qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
            prev
              ? {
                  ...prev,
                  highlights: prev.highlights.filter((h) => h.id !== item.id),
                }
              : prev,
          );
          await qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true });
        }
        if (!isSameTenantEpoch(activeScope, startEpoch)) {
          return;
        }
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFound();
          return;
        }
        setFeedback({ tone: 'danger', text: formatOutcomeError(outcome) });
        return;
      }

      qc.setQueryData<MeetingHighlights>(highlightsQueryKey, (prev) =>
        prev
          ? {
              ...prev,
              highlights: prev.highlights.filter((h) => h.id !== item.id),
            }
          : prev,
      );
      await qc.invalidateQueries({ queryKey: highlightsQueryKey, exact: true });
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }
      setFeedback({ tone: 'info', text: t('meetings.detail.highlights.removedSuccess') });
    } finally {
      if (scopeRef.current === activeScope) {
        actingRef.current = false;
        if (mountedRef.current) {
          setRemovingId(null);
        }
      }
    }
  }

  function handleConfirmRemove(item: MeetingHighlight) {
    if (!mountedRef.current || actingRef.current || isReadOnly) return;
    if (!canRemoveMeetingHighlight({ role, isRecorder, mine: item.mine, isReadOnly })) return;
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    const timeLabel = formatHighlightRangeLabel(item);
    const who = item.mine
      ? t('meetings.detail.highlights.you')
      : (item.markedBy ?? t('meetings.detail.highlights.aMember'));

    Alert.alert(
      t('meetings.detail.highlights.removeConfirmTitle'),
      item.mine
        ? t('meetings.detail.highlights.removeConfirmBody', { time: timeLabel })
        : t('meetings.detail.highlights.removeConfirmOtherBody', { time: timeLabel, who }),
      [
        { text: t('meetings.detail.highlights.removeCancel'), style: 'cancel' },
        {
          text: t('meetings.detail.highlights.removeConfirmAction'),
          style: 'destructive',
          onPress: () => {
            if (!isSameTenantEpoch(targetScope, startEpoch)) {
              return;
            }
            void handleExecuteRemove(item);
          },
        },
      ],
    );
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.highlights.heading')}</SectionHeading>
        {highlights.length > 0 ? (
          <Badge
            label={t('meetings.detail.highlights.countBadge', { count: String(highlights.length) })}
            tone="info"
          />
        ) : null}
      </View>

      {highlightsQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {errorReason === 'rate-limited' && highlightsQuery.error.retryAfterSeconds
                ? t('meetings.detail.error.rateLimitedWait', {
                    seconds: String(highlightsQuery.error.retryAfterSeconds),
                  })
                : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                  ? t(safeMeetingErrorKey(errorReason))
                  : t('meetings.detail.highlights.loadError')}
            </Body>
          </Banner>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            onPress={() => void highlightsQuery.refetch()}
          />
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          <Body tone="muted">{t('meetings.detail.highlights.desc')}</Body>

          {ownCount >= HIGHLIGHTS_PER_MEMBER_MAX ? (
            <Banner tone="warn">
              <Body tone="warning">
                {t('meetings.detail.highlights.limitBanner', {
                  max: String(HIGHLIGHTS_PER_MEMBER_MAX),
                })}
              </Body>
            </Banner>
          ) : null}

          {feedback ? (
            <Banner tone={feedback.tone}>
              <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
            </Banner>
          ) : null}

          <View style={{ gap: 8 }}>
            {highlights.map((item) => {
              const lines = linesOf(item, safeSegments);
              const shown = lines.slice(0, HIGHLIGHT_PREVIEW_LINES_MAX);
              const timeLabel = formatHighlightRangeLabel(item);
              const who = item.mine
                ? t('meetings.detail.highlights.you')
                : (item.markedBy ?? t('meetings.detail.highlights.aMember'));
              const canRemove = canRemoveMeetingHighlight({
                role,
                isRecorder,
                mine: item.mine,
                isReadOnly,
              });
              const isRemoving = removingId === item.id;
              const isCopied = copiedId === item.id;

              return (
                <View
                  key={item.id}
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
                  <View style={[styles.actionsRow, { alignItems: 'center' }]}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.highlights.jumpA11y', {
                        time: timeLabel,
                      })}
                      onPress={() => onJumpToHighlight(item.startSeconds)}
                      style={{
                        minHeight: 44,
                        minWidth: 44,
                        paddingHorizontal: 10,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: palette.primary,
                        backgroundColor: palette.badgeBg,
                        alignItems: 'center',
                        justifyContent: 'center',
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
                        {timeLabel}
                      </Text>
                    </Pressable>
                    <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                      {t('meetings.detail.highlights.markedBy', { who })}
                    </Text>
                  </View>

                  {shown.length === 0 ? (
                    <Body tone="muted">{t('meetings.detail.highlights.noLines')}</Body>
                  ) : (
                    <View style={{ gap: 4 }}>
                      {shown.map((line) => (
                        <Text key={line.id} style={[styles.body, { color: palette.text }]}>
                          <Text style={{ fontWeight: '700' }}>{`${line.speakerLabel}: `}</Text>
                          {line.text}
                        </Text>
                      ))}
                      {lines.length > shown.length ? (
                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.detail.highlights.moreLines', {
                            count: String(lines.length - shown.length),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  )}

                  {lines.length > 0 || canRemove ? (
                    <View style={styles.actionsRow}>
                      {lines.length > 0 ? (
                        <SecondaryButton
                          label={
                            isCopied
                              ? t('meetings.detail.highlights.copied')
                              : t('meetings.detail.highlights.copy')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.copyA11y', {
                            time: timeLabel,
                          })}
                          disabled={removingId !== null}
                          onPress={() => void handleCopyHighlight(item, lines)}
                        />
                      ) : null}
                      {canRemove ? (
                        <SecondaryButton
                          label={
                            isRemoving
                              ? t('meetings.detail.highlights.removing')
                              : t('meetings.detail.highlights.remove')
                          }
                          accessibilityLabel={t('meetings.detail.highlights.removeA11y', {
                            time: timeLabel,
                          })}
                          busy={isRemoving}
                          disabled={removingId !== null}
                          onPress={() => handleConfirmRemove(item)}
                        />
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        </View>
      )}
    </View>
  );
}
