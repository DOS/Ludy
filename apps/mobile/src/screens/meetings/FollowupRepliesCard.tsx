// SPDX-License-Identifier: AGPL-3.0-only
// Follow-up Reply Tracking card (issue #9741, Refs #4889, Slice 3t):
// Recorder-only card displaying deterministic verified recipient reply status via
// `meetings.followup.replies` (per-recipient `repliedAt`, `inboxAccess` guard, `unverified` count;
// zero AI; `refetchOnWindowFocus: false`), plus optional lazy opt-in Vy per-action-item reply
// verification (`meetings.followup.replyStatus` + `meetings.followup.replyCheck`) with exact quoted
// sentences and all truncation/cap notices (`itemsCut`, `repliesCut`, `mailsCut`, `repliesClipped`).

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingFollowupReplies,
  loadMeetingFollowupReplyStatus,
  runMeetingFollowupReplyCheck,
  type LoadedFollowupReplyStatus,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canShowFollowupReplies,
  FOLLOWUP_REPLY_ITEMS_MAX,
  FOLLOWUP_REPLY_MESSAGE_CHARS_MAX,
  followupReplyCutNotices,
  followupReplyRunErrorCodeKey,
  formatAskEstimateCost,
  safeMeetingErrorKey,
  summarizeFollowupReplies,
  type MeetingFollowupReplies,
  type MeetingFollowupReplyCheckAnswer,
} from './model.ts';

interface FollowupRepliesCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  accessRevoked: boolean;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatReplyActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'followup-reply-busy') &&
    outcome.retryAfterSeconds
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function FollowupRepliesCard(props: FollowupRepliesCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    locale,
    aiEnabled,
    isReadOnly,
    accessRevoked,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<MeetingFollowupReplyCheckAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    actingRef.current = false;
    requestSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setVyLoading(false);
    setVyAnswer(null);
    setVyError(null);
  }, [currentScope]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const sameOnlineTenant =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!sameOnlineTenant && mountedRef.current) {
        actingRef.current = false;
        requestSeqRef.current += 1;
        setVyLoading(false);
      }
    });
  }, [serverUrl, orgSlug, userId]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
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

  const eligible = canShowFollowupReplies({
    isRecorder,
    role,
    isModuleDisabled: false,
    isNotFound: false,
    isAuthError: false,
    accessRevoked,
  });

  const repliesQueryKey = useMemo(
    () => ['meetings', 'followup-replies', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const replyStatusQueryKey = useMemo(
    () => ['meetings', 'followup-reply-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Deterministic reply status list (zero AI; `refetchOnWindowFocus: false`).
  const repliesQuery = useQuery<MeetingFollowupReplies, QueryReasonError>({
    queryKey: repliesQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingFollowupReplies(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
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
    enabled: eligible && !isReadOnly,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const replies = repliesQuery.data ?? null;
  const summary = useMemo(
    () => (replies ? summarizeFollowupReplies(replies) : null),
    [replies],
  );

  // Lazily check Vy reply-check availability ONLY when at least one verified reply exists AND AI is on.
  const canQueryReplyStatus =
    eligible &&
    !isReadOnly &&
    aiEnabled &&
    summary !== null &&
    summary.hasInboxAccess &&
    summary.repliedCount > 0;

  const replyStatusQuery = useQuery<LoadedFollowupReplyStatus, QueryReasonError>({
    queryKey: replyStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingFollowupReplyStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          aiEnabled,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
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
    enabled: canQueryReplyStatus,
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = repliesQuery.error ?? replyStatusQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [repliesQuery.error, replyStatusQuery.error]);

  async function handleRunVyReplyCheck() {
    if (!canQueryReplyStatus || actingRef.current || !replyStatusQuery.data?.status.enabled) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setVyLoading(true);
    setVyError(null);
    try {
      const outcome = await runMeetingFollowupReplyCheck(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          aiEnabled,
          accessRevoked,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        requestSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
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
        setVyError(formatReplyActionError(outcome));
        return;
      }
      setVyAnswer(outcome.value);
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        setVyLoading(false);
      }
    }
  }

  // Nothing before load, on error, offline without data, or when no follow-up email has been sent.
  if (!eligible || !replies || !summary || summary.total === 0) {
    return null;
  }

  const replyStatus = aiEnabled ? replyStatusQuery.data?.status ?? null : null;
  const replyEstimate = aiEnabled ? replyStatusQuery.data?.estimate ?? null : null;
  const replyEstimateTokens = replyEstimate
    ? replyEstimate.inputTokens + replyEstimate.outputTokens
    : null;
  const replyFormattedCost = replyEstimate ? formatAskEstimateCost(replyEstimate.cost, locale) : null;
  const cutNotices = vyAnswer ? followupReplyCutNotices(vyAnswer) : [];

  function renderCutNotices() {
    if (cutNotices.length === 0) return null;
    return (
      <View style={{ gap: 4 }}>
        {cutNotices.map((notice) => {
          const text =
            notice.kind === 'itemsCut'
              ? t('meetings.detail.followupReplies.vyCutItems', {
                  count: String(notice.count),
                  max: String(FOLLOWUP_REPLY_ITEMS_MAX),
                })
              : notice.kind === 'repliesCut'
                ? t('meetings.detail.followupReplies.vyCutReplies', {
                    count: String(notice.count),
                  })
                : notice.kind === 'mailsCut'
                  ? t('meetings.detail.followupReplies.vyCutMails', {
                      count: String(notice.count),
                    })
                  : t('meetings.detail.followupReplies.vyRepliesClipped', {
                      count: String(notice.count),
                      max: formatNumberForLocale(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX, locale),
                    });
          return (
            <Body key={notice.kind} tone="muted">
              {text}
            </Body>
          );
        })}
      </View>
    );
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <SectionHeading>{t('meetings.detail.followupReplies.title')}</SectionHeading>
        </View>
        {!isReadOnly ? (
          <SecondaryButton
            label={t('meetings.detail.followupReplies.refresh')}
            busy={repliesQuery.isFetching && !repliesQuery.isPending}
            disabled={repliesQuery.isFetching || vyLoading}
            onPress={() => void repliesQuery.refetch()}
          />
        ) : null}
      </View>

      {!summary.hasInboxAccess ? (
        <Body tone="muted">{t('meetings.detail.followupReplies.noAccess')}</Body>
      ) : (
        <>
          <Body>
            {t('meetings.detail.followupReplies.summary', {
              replied: String(summary.repliedCount),
              total: String(summary.total),
            })}
          </Body>

          <View style={{ gap: 6 }}>
            {replies.recipients.map((recipient) => (
              <View
                key={recipient.address}
                style={{
                  borderWidth: 1,
                  borderColor: palette.border,
                  borderRadius: 10,
                  padding: 10,
                  backgroundColor: palette.background,
                  gap: 4,
                }}
              >
                <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                  {recipient.address}
                </Text>
                {recipient.repliedAt === null ? (
                  <Body tone="muted">{t('meetings.detail.followupReplies.notYet')}</Body>
                ) : (
                  <View style={{ alignSelf: 'flex-start' }}>
                    <Badge
                      label={t('meetings.detail.followupReplies.repliedOn', {
                        date: formatDateShort(recipient.repliedAt, locale),
                      })}
                      tone="success"
                    />
                  </View>
                )}
              </View>
            ))}
          </View>

          {summary.unverifiedCount > 0 ? (
            <Body tone="muted">
              {t('meetings.detail.followupReplies.unverified', {
                count: String(summary.unverifiedCount),
              })}
            </Body>
          ) : null}

          <Body tone="muted">
            {summary.repliedCount === 0
              ? t('meetings.detail.followupReplies.noteNone')
              : t('meetings.detail.followupReplies.noteReplied')}
          </Body>

          {summary.repliedCount > 0 ? (
            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: palette.border,
                paddingTop: 10,
                gap: 8,
              }}
            >
              <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                {t('meetings.detail.followupReplies.vyHeading')}
              </Text>

              {!aiEnabled ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyAiOff')}</Body>
              ) : isReadOnly ? (
                <Body tone="muted">{t('meetings.detail.offlineReadOnly')}</Body>
              ) : replyStatusQuery.isPending ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator color={palette.primary} />
                  <Body tone="muted">{t('meetings.detail.followupReplies.vyCheckingStatus')}</Body>
                </View>
              ) : replyStatus?.reason === 'off' ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyAiOff')}</Body>
              ) : replyStatus?.reason === 'auto_draft_off' ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyAutoDraftOff')}</Body>
              ) : replyStatus?.reason === 'forbidden' ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyUnavailableForbidden')}</Body>
              ) : replyStatus?.reason === 'paused' ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyUnavailablePaused')}</Body>
              ) : replyStatus?.reason === 'budget' ? (
                <Body tone="muted">{t('meetings.detail.followupReplies.vyUnavailableBudget')}</Body>
              ) : replyStatus?.enabled ? (
                <View style={{ gap: 8 }}>
                  <View style={{ alignSelf: 'flex-start' }}>
                    <SecondaryButton
                      label={
                        vyLoading
                          ? t('meetings.detail.followupReplies.vyRunning')
                          : vyAnswer
                            ? t('meetings.detail.followupReplies.vyRetry')
                            : t('meetings.detail.followupReplies.vyAsk')
                      }
                      busy={vyLoading}
                      disabled={vyLoading}
                      onPress={() => void handleRunVyReplyCheck()}
                    />
                  </View>

                  {replyEstimateTokens !== null ? (
                    <Body tone="muted">
                      {replyFormattedCost
                        ? t('meetings.detail.followup.vyEstimateCost', {
                            tokens: formatNumberForLocale(replyEstimateTokens, locale),
                            cost: replyFormattedCost,
                          })
                        : t('meetings.detail.followup.vyEstimateTokens', {
                            tokens: formatNumberForLocale(replyEstimateTokens, locale),
                          })}
                    </Body>
                  ) : null}

                  {vyError ? (
                    <Banner tone="danger">
                      <Body tone="danger">{vyError}</Body>
                    </Banner>
                  ) : null}

                  {!vyLoading && vyAnswer?.state === 'failed' ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t(followupReplyRunErrorCodeKey(vyAnswer.errorCode))}
                      </Body>
                    </Banner>
                  ) : null}

                  {!vyLoading && vyAnswer?.state === 'none' ? (
                    <View style={{ gap: 4 }}>
                      <Body tone="muted">{t('meetings.detail.followupReplies.vyNone')}</Body>
                      {renderCutNotices()}
                    </View>
                  ) : null}

                  {!vyLoading && vyAnswer?.state === 'checked' ? (
                    <View
                      style={{
                        borderWidth: 1,
                        borderColor: palette.border,
                        borderRadius: 10,
                        padding: 10,
                        backgroundColor: palette.background,
                        gap: 8,
                      }}
                    >
                      <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                        {t('meetings.detail.followupReplies.vyResultsTitle')}
                      </Text>

                      {vyAnswer.dropped > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.followupReplies.vyDropped', {
                            count: String(vyAnswer.dropped),
                          })}
                        </Body>
                      ) : null}

                      {renderCutNotices()}

                      {vyAnswer.items.map((item) => {
                        const tone =
                          item.status === 'confirmed'
                            ? 'success'
                            : item.status === 'disputed'
                              ? 'danger'
                              : 'info';
                        const statusLabel =
                          item.status === 'confirmed'
                            ? t('meetings.detail.followupReplies.vyStatus.confirmed')
                            : item.status === 'disputed'
                              ? t('meetings.detail.followupReplies.vyStatus.disputed')
                              : t('meetings.detail.followupReplies.vyStatus.no_word');
                        return (
                          <View
                            key={item.itemId}
                            style={{
                              borderTopWidth: 1,
                              borderTopColor: palette.border,
                              paddingTop: 8,
                              gap: 4,
                            }}
                          >
                            <View style={styles.actionsRow}>
                              <Badge label={statusLabel} tone={tone} />
                            </View>
                            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
                              {item.title}
                            </Text>
                            {item.quote !== null ? (
                              <View
                                style={{
                                  borderLeftWidth: 3,
                                  borderLeftColor: palette.border,
                                  paddingLeft: 10,
                                }}
                              >
                                <Body tone="muted">{`"${item.quote}"`}</Body>
                              </View>
                            ) : null}
                            {item.address !== null && item.repliedAt !== null ? (
                              <Body tone="muted">
                                {`${item.address} (${formatDateShort(item.repliedAt, locale)})`}
                              </Body>
                            ) : null}
                          </View>
                        );
                      })}

                      <Body tone="muted">{t('meetings.detail.followupReplies.vyReadOnlyNote')}</Body>
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
