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
  epoch?: number;
};

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(err && err.message === 'stale-session' && !err.reason);
}

function isRevocationReason(reason: MeetingActionFailureReason | undefined): boolean {
  return reason === 'auth' || reason === 'module-disabled' || reason === 'not-found';
}

function followupRepliesFingerprint(data: MeetingFollowupReplies | null): string | null {
  if (!data) return null;
  const recipientParts = data.recipients.map(
    (recipient) =>
      `${recipient.address}\u001f${recipient.repliedAt ?? ''}\u001f${recipient.conversationId ?? ''}`,
  );
  return `${data.meetingId}\u001e${data.inboxAccess ? '1' : '0'}\u001e${data.unverified}\u001e${recipientParts.join('\u001d')}`;
}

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
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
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

  const eligible = canShowFollowupReplies({
    isRecorder,
    role,
    isModuleDisabled: false,
    isNotFound: false,
    isAuthError: false,
    accessRevoked,
  });

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<MeetingFollowupReplyCheckAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [replyStatusRetrying, setReplyStatusRetrying] = useState(false);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const refreshingRef = useRef(false);
  const replyStatusRetryingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const accessRevokedRef = useRef(accessRevoked);
  const aiEnabledRef = useRef(aiEnabled);
  const isReadOnlyRef = useRef(isReadOnly);
  const eligibleRef = useRef(eligible);
  const canQueryReplyStatusRef = useRef(false);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const prevRepliesFingerprintRef = useRef<string | null>(null);

  function resetVyState() {
    actingRef.current = false;
    replyStatusRetryingRef.current = false;
    requestSeqRef.current += 1;
    if (!mountedRef.current) return;
    setVyLoading(false);
    setVyAnswer(null);
    setVyError(null);
    setReplyStatusRetrying(false);
  }

  function resetCardState() {
    actingRef.current = false;
    refreshingRef.current = false;
    replyStatusRetryingRef.current = false;
    requestSeqRef.current += 1;
    refreshSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    if (!mountedRef.current) return;
    setVyLoading(false);
    setVyAnswer(null);
    setVyError(null);
    setRefreshing(false);
    setReplyStatusRetrying(false);
  }

  function isSameOnlineTenant(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      ((userId === null && bound === null) || bound === userId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isSameOnlineTenant();
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      refreshingRef.current = false;
      replyStatusRetryingRef.current = false;
      requestSeqRef.current += 1;
      refreshSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    accessRevokedRef.current = accessRevoked;
    aiEnabledRef.current = aiEnabled;
    isReadOnlyRef.current = isReadOnly;
    eligibleRef.current = eligible;
  }, [accessRevoked, aiEnabled, isReadOnly, eligible]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    scopeRef.current = currentScope;
    prevRepliesFingerprintRef.current = null;
    resetCardState();
  }, [currentScope]);

  useEffect(() => {
    if (accessRevoked || !eligible) {
      resetCardState();
    }
  }, [accessRevoked, eligible]);

  useEffect(() => {
    if (!aiEnabled) {
      resetVyState();
    }
  }, [aiEnabled]);

  useEffect(() => {
    if (isReadOnly) {
      refreshingRef.current = false;
      refreshSeqRef.current += 1;
      resetVyState();
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  }, [isReadOnly]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameOnlineTenant =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        ((userId === null && bound === null) || bound === userId);
      if (!sameOnlineTenant) {
        resetCardState();
      }
    });
  }, [serverUrl, orgSlug, userId]);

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
      const activeScope = scopeRef.current;
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingFollowupReplies(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          isRecorder,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        accessRevokedRef.current ||
        !eligibleRef.current ||
        isReadOnlyRef.current
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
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
  const repliesFingerprint = useMemo(() => followupRepliesFingerprint(replies), [replies]);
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
      const activeScope = scopeRef.current;
      if (!isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadMeetingFollowupReplyStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              mountedRef.current &&
              scopeRef.current === activeScope &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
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
        signal.aborted ||
        !isSameOnlineTenantEpoch(startEpoch) ||
        accessRevokedRef.current ||
        !eligibleRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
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
    canQueryReplyStatusRef.current = canQueryReplyStatus;
  }, [canQueryReplyStatus]);

  useEffect(() => {
    const prev = prevRepliesFingerprintRef.current;
    prevRepliesFingerprintRef.current = repliesFingerprint;
    if (prev !== null && prev !== repliesFingerprint) {
      resetVyState();
    }
  }, [repliesFingerprint]);

  useEffect(() => {
    const errors = [repliesQuery.error, replyStatusQuery.error].filter(
      (err): err is QueryReasonError => err !== null && err !== undefined && !isStaleSessionError(err),
    );
    if (errors.length === 0) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }

    const revokedErr = errors.find(
      (err) => err.reason === 'module-disabled' || err.reason === 'auth',
    );
    const notFoundErr = errors.find((err) => err.reason === 'not-found');
    if (!revokedErr) {
      revokedErrRef.current = null;
    }
    if (!notFoundErr) {
      notFoundErrRef.current = null;
    }

    if (
      !mountedRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      !eligible ||
      !eligibleRef.current ||
      isReadOnly ||
      isReadOnlyRef.current
    ) {
      return;
    }

    if (revokedErr) {
      if (revokedErrRef.current !== revokedErr) {
        const errEpoch =
          typeof revokedErr.epoch === 'number' ? revokedErr.epoch : meetingsCache.epoch();
        if (!isSameOnlineTenantEpoch(errEpoch)) {
          return;
        }
        revokedErrRef.current = revokedErr;
        onScopeRevokedRef.current();
      }
      return;
    }

    if (notFoundErr) {
      if (notFoundErrRef.current !== notFoundErr) {
        const errEpoch =
          typeof notFoundErr.epoch === 'number' ? notFoundErr.epoch : meetingsCache.epoch();
        if (!isSameOnlineTenantEpoch(errEpoch)) {
          return;
        }
        notFoundErrRef.current = notFoundErr;
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    repliesQuery.error,
    replyStatusQuery.error,
    accessRevoked,
    eligible,
    isReadOnly,
    serverUrl,
    orgSlug,
    userId,
  ]);

  async function handleRefresh() {
    if (
      refreshingRef.current ||
      replyStatusRetryingRef.current ||
      actingRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = scopeRef.current;
    const startSeq = requestSeqRef.current;
    const refreshSeq = ++refreshSeqRef.current;
    const beforeFingerprint = followupRepliesFingerprint(repliesQuery.data ?? null);

    refreshingRef.current = true;
    setRefreshing(true);
    try {
      const repliesResult = await repliesQuery.refetch();
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        refreshSeqRef.current !== refreshSeq ||
        !eligibleRef.current ||
        accessRevokedRef.current ||
        isReadOnlyRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }

      if (repliesResult?.error) {
        return;
      }

      const refreshedReplies = repliesResult?.data ?? repliesQuery.data ?? null;
      const afterFingerprint = followupRepliesFingerprint(refreshedReplies);
      if (
        beforeFingerprint !== null &&
        afterFingerprint !== null &&
        afterFingerprint !== beforeFingerprint
      ) {
        prevRepliesFingerprintRef.current = afterFingerprint;
        if (requestSeqRef.current === startSeq) {
          requestSeqRef.current += 1;
          setVyAnswer(null);
          setVyError(null);
        }
      }

      const refreshedSummary = refreshedReplies ? summarizeFollowupReplies(refreshedReplies) : null;
      const shouldRefetchReplyStatus =
        aiEnabledRef.current &&
        (refreshedSummary !== null
          ? refreshedSummary.hasInboxAccess && refreshedSummary.repliedCount > 0
          : canQueryReplyStatusRef.current);

      if (shouldRefetchReplyStatus) {
        await replyStatusQuery.refetch();
      }
    } catch {
      // Query errors are surfaced through repliesQuery.error / replyStatusQuery.error.
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        refreshSeqRef.current === refreshSeq
      ) {
        refreshingRef.current = false;
        setRefreshing(false);
      }
    }
  }

  async function handleRetryReplyStatus() {
    if (
      replyStatusRetryingRef.current ||
      refreshingRef.current ||
      actingRef.current ||
      !canQueryReplyStatusRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      isReadOnlyRef.current ||
      !aiEnabledRef.current
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = scopeRef.current;
    const retrySeq = ++refreshSeqRef.current;

    replyStatusRetryingRef.current = true;
    setReplyStatusRetrying(true);
    try {
      await replyStatusQuery.refetch();
    } catch {
      // Query errors are surfaced through replyStatusQuery.error.
    } finally {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        refreshSeqRef.current === retrySeq
      ) {
        replyStatusRetryingRef.current = false;
        setReplyStatusRetrying(false);
      }
    }
  }

  async function handleRunVyReplyCheck() {
    if (
      !canQueryReplyStatus ||
      !canQueryReplyStatusRef.current ||
      !eligibleRef.current ||
      accessRevokedRef.current ||
      !aiEnabledRef.current ||
      isReadOnlyRef.current ||
      actingRef.current ||
      refreshingRef.current ||
      replyStatusRetryingRef.current ||
      !replyStatusQuery.data?.status.enabled
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const activeScope = scopeRef.current;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setVyLoading(true);
    setVyError(null);
    setVyAnswer(null);
    try {
      const outcome = await runMeetingFollowupReplyCheck(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              mountedRef.current &&
              scopeRef.current === activeScope &&
              requestSeqRef.current === seq &&
              isSameOnlineTenantEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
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
        accessRevokedRef.current ||
        !aiEnabledRef.current ||
        isReadOnlyRef.current ||
        !eligibleRef.current ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        setVyAnswer(null);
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
      setVyError(null);
      setVyAnswer(outcome.value);
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        requestSeqRef.current === seq &&
        !accessRevokedRef.current &&
        aiEnabledRef.current &&
        !isReadOnlyRef.current &&
        eligibleRef.current &&
        isSameOnlineTenantEpoch(startEpoch)
      ) {
        setVyAnswer(null);
        setVyError(t(safeMeetingErrorKey('refused')));
      }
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

  const repliesBannerError =
    !isReadOnly &&
    repliesQuery.error &&
    !isStaleSessionError(repliesQuery.error) &&
    !isRevocationReason(repliesQuery.error.reason)
      ? formatReplyActionError({
          reason: repliesQuery.error.reason ?? 'refused',
          retryAfterSeconds: repliesQuery.error.retryAfterSeconds ?? null,
        })
      : null;

  const replyStatusBannerError =
    aiEnabled &&
    !isReadOnly &&
    replyStatusQuery.isError &&
    !isStaleSessionError(replyStatusQuery.error) &&
    !isRevocationReason(replyStatusQuery.error?.reason)
      ? formatReplyActionError({
          reason: replyStatusQuery.error?.reason ?? 'refused',
          retryAfterSeconds: replyStatusQuery.error?.retryAfterSeconds ?? null,
        })
      : null;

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
            busy={refreshing || (repliesQuery.isFetching && !repliesQuery.isPending)}
            disabled={
              refreshing ||
              replyStatusRetrying ||
              repliesQuery.isFetching ||
              replyStatusQuery.isFetching ||
              vyLoading
            }
            onPress={() => void handleRefresh()}
          />
        ) : null}
      </View>

      {repliesBannerError ? (
        <Banner tone="danger">
          <Body tone="danger">{repliesBannerError}</Body>
        </Banner>
      ) : null}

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
            {replies.recipients.map((recipient, idx) => (
              <View
                key={`${recipient.address}:${idx}`}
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
                  <ActivityIndicator
                    color={palette.primary}
                    accessibilityLabel={t('meetings.detail.followupReplies.vyCheckingStatus')}
                  />
                  <Body tone="muted">{t('meetings.detail.followupReplies.vyCheckingStatus')}</Body>
                </View>
              ) : (
                <>
                  {replyStatusBannerError ? (
                    <View style={{ gap: 8 }}>
                      <Banner tone="danger">
                        <Body tone="danger">{replyStatusBannerError}</Body>
                      </Banner>
                      <View style={{ alignSelf: 'flex-start' }}>
                        <SecondaryButton
                          label={t('meetings.prep.retry')}
                          busy={replyStatusRetrying || replyStatusQuery.isFetching}
                          disabled={
                            replyStatusRetrying ||
                            refreshing ||
                            replyStatusQuery.isFetching ||
                            vyLoading
                          }
                          onPress={() => void handleRetryReplyStatus()}
                        />
                      </View>
                    </View>
                  ) : null}

                  {replyStatus?.reason === 'off' ? (
                    <Body tone="muted">{t('meetings.detail.followupReplies.vyAiOff')}</Body>
                  ) : replyStatus?.reason === 'auto_draft_off' ? (
                    <Body tone="muted">{t('meetings.detail.followupReplies.vyAutoDraftOff')}</Body>
                  ) : replyStatus?.reason === 'forbidden' ? (
                    <Body tone="muted">
                      {t('meetings.detail.followupReplies.vyUnavailableForbidden')}
                    </Body>
                  ) : replyStatus?.reason === 'paused' ? (
                    <Body tone="muted">
                      {t('meetings.detail.followupReplies.vyUnavailablePaused')}
                    </Body>
                  ) : replyStatus?.reason === 'budget' ? (
                    <Body tone="muted">
                      {t('meetings.detail.followupReplies.vyUnavailableBudget')}
                    </Body>
                  ) : replyStatus?.enabled ? (
                    <View style={{ gap: 8 }}>
                      <View style={{ alignSelf: 'flex-start' }}>
                        <SecondaryButton
                          label={
                            vyLoading
                              ? t('meetings.detail.followupReplies.vyRunning')
                              : vyAnswer || vyError
                                ? t('meetings.detail.followupReplies.vyRetry')
                                : t('meetings.detail.followupReplies.vyAsk')
                          }
                          busy={vyLoading}
                          disabled={vyLoading || refreshing || replyStatusRetrying}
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

                          {vyAnswer.items.map((item, idx) => {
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
                                key={`${item.itemId}:${idx}`}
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
                                <Text
                                  style={[styles.body, { color: palette.text, fontWeight: '600' }]}
                                >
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

                          <Body tone="muted">
                            {t('meetings.detail.followupReplies.vyReadOnlyNote')}
                          </Body>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : null}
        </>
      )}
    </View>
  );
}
