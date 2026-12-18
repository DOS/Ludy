// SPDX-License-Identifier: AGPL-3.0-only
// Reader Catch-Up Card for MeetingDetailScreen (issue #9775, Refs #4889, Slice 3x):
// Rendered only for non-recorder, non-viewer readers on published minutes.
// Loads `meetings.catchUp.status` once (`staleTime: Infinity`, `refetchOnWindowFocus: false` since
// `sensitive: true`), always displaying deterministic "Việc của bạn" (`yourItems`, max 25) even when
// AI is off, plus optional 1-tap "Cập nhật nhanh cho tôi" (`meetings.catchUp.write`) with citations.

import { useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadMeetingCatchUpStatus,
  writeMeetingCatchUp,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canViewCatchUpCard,
  catchUpRunErrorCodeKey,
  classifyCatchUpItemUrgency,
  formatAskEstimateCost,
  formatCatchUpPlainText,
  safeMeetingErrorKey,
  type CatchUpAnswer,
  type CatchUpStatus,
} from './model.ts';

interface CatchUpCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  hasPublishedMinutes: boolean;
  resultsRestricted: boolean;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

function todayVietnamIso(): string {
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch {
    // Fallback below when Intl timezone formatting is unavailable.
  }
  return new Date().toISOString().slice(0, 10);
}

function formatNumberForLocale(value: number, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'vi' ? 'vi-VN' : 'en-US').format(value);
  } catch {
    return String(value);
  }
}

function formatCatchUpActionError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    (outcome.reason === 'rate-limited' || outcome.reason === 'catch-up-busy') &&
    outcome.retryAfterSeconds
  ) {
    return t('meetings.detail.catchUp.error.busyWait', {
      seconds: String(outcome.retryAfterSeconds),
    });
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

export function CatchUpCard(props: CatchUpCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    hasPublishedMinutes,
    resultsRestricted,
    locale,
    aiEnabled,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const todayIso = useMemo(() => todayVietnamIso(), []);

  const [vyLoading, setVyLoading] = useState(false);
  const [vyAnswer, setVyAnswer] = useState<CatchUpAnswer | null>(null);
  const [vyError, setVyError] = useState<string | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const catchUpActingRef = useRef(false);
  const catchUpSeqRef = useRef(0);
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
    catchUpActingRef.current = false;
    catchUpSeqRef.current += 1;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    setVyLoading(false);
    setVyAnswer(null);
    setVyError(null);
    setShareFeedback(null);
  }, [currentScope]);

  useEffect(() => {
    if (!aiEnabled) {
      catchUpActingRef.current = false;
      catchUpSeqRef.current += 1;
      setVyLoading(false);
      setVyAnswer(null);
      setVyError(null);
    }
  }, [aiEnabled]);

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
        catchUpActingRef.current = false;
        catchUpSeqRef.current += 1;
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

  const eligible = canViewCatchUpCard({
    isRecorder,
    role,
    hasPublishedMinutes,
    resultsRestricted,
    accessRevoked,
  });

  const statusQueryKey = useMemo(
    () => ['meetings', 'catch-up', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const statusQuery = useQuery<CatchUpStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async () => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingCatchUpStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedMinutes,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.retryAfterSeconds = outcome.retryAfterSeconds ?? null;
        if (isSameOnlineTenantEpoch(startEpoch)) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            revokedErrRef.current = err;
            onScopeRevokedRef.current();
          } else if (outcome.reason === 'not-found') {
            notFoundErrRef.current = err;
            onMeetingNotFoundRef.current();
          }
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: eligible && hasLiveDetail && !isReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = statusQuery.error;
    if (!err) return;
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [statusQuery.error]);

  async function handleRunCatchUp() {
    if (!eligible || isReadOnly || !aiEnabled || vyLoading || catchUpActingRef.current) return;
    const status = statusQuery.data;
    if (!status || !status.available) return;

    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++catchUpSeqRef.current;
    catchUpActingRef.current = true;
    setVyLoading(true);
    setVyError(null);

    try {
      const outcome = await writeMeetingCatchUp(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          isRecorder,
          hasPublishedMinutes,
          aiEnabled,
          resultsRestricted,
          accessRevoked,
        },
      );
      if (!mountedRef.current || scopeRef.current !== activeScope || catchUpSeqRef.current !== seq) {
        return;
      }
      if (!isSameOnlineTenantEpoch(startEpoch)) {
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
        setVyError(formatCatchUpActionError(outcome));
        return;
      }
      setVyAnswer(outcome.value);
    } finally {
      if (scopeRef.current === activeScope && catchUpSeqRef.current === seq) {
        catchUpActingRef.current = false;
        if (mountedRef.current) {
          setVyLoading(false);
        }
      }
    }
  }

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    const status = statusQuery.data;
    if (!status) return;
    const text = formatCatchUpPlainText({
      meetingTitle,
      yourItems: status.yourItems,
      vyAnswer,
      locale,
    });
    if (!text) return;
    setShareFeedback(null);
    if (mode === 'copy') {
      const copied = await sharePort.copyText(text);
      if (!mountedRef.current) return;
      setShareFeedback(
        copied
          ? { tone: 'info', text: t('meetings.detail.catchUp.copied') }
          : { tone: 'danger', text: t('meetings.detail.catchUp.shareUnavailable') },
      );
      return;
    }
    const result = await sharePort.shareText({
      title: t('meetings.detail.catchUp.title'),
      message: text,
    });
    if (!mountedRef.current) return;
    if (result === 'shared') {
      setShareFeedback({ tone: 'info', text: t('meetings.detail.catchUp.shared') });
    } else if (result === 'unavailable') {
      setShareFeedback({ tone: 'danger', text: t('meetings.detail.catchUp.shareUnavailable') });
    }
  }

  if (!eligible) return null;

  const status = statusQuery.data;
  if (status && (status.reason === 'is_recorder' || status.reason === 'not_published')) {
    return null;
  }

  const yourItems = status?.yourItems ?? [];
  const hasShareable = yourItems.length > 0 || (vyAnswer?.state === 'written' && vyAnswer.lines.length > 0);
  const canRunVy = Boolean(status?.available && aiEnabled && !isReadOnly);
  const estimateCost = status?.estimate?.cost
    ? formatAskEstimateCost(status.estimate.cost, locale)
    : null;
  const estimateTokens = status?.estimate
    ? status.estimate.inputTokens + status.estimate.outputTokens
    : null;

  const blockedMessage = (() => {
    if (isReadOnly) return t('meetings.detail.catchUp.blocked.offline');
    if (!status) return null;
    if (status.reason === 'redacted') return t('meetings.detail.catchUp.blocked.redacted');
    if (status.reason === 'forbidden') return t('meetings.detail.catchUp.blocked.forbidden');
    if (status.reason === 'paused') return t('meetings.detail.catchUp.blocked.paused');
    if (status.reason === 'budget') return t('meetings.detail.catchUp.blocked.budget');
    if (!aiEnabled || status.reason === 'off') return t('meetings.detail.catchUp.blocked.off');
    return null;
  })();

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.catchUp.title')}</SectionHeading>
        {yourItems.length > 0 ? (
          <Badge
            label={t('meetings.detail.catchUp.yourItemsTitle', { count: String(yourItems.length) })}
            tone="info"
          />
        ) : null}
      </View>
      <Body tone="muted">{t('meetings.detail.catchUp.subtitle')}</Body>

      {isReadOnly ? (
        <Banner tone="info">
          <Body tone="muted">{t('meetings.detail.catchUp.blocked.offline')}</Body>
        </Banner>
      ) : statusQuery.isPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.catchUp.loading')} />
          <Body tone="muted">{t('meetings.detail.catchUp.loading')}</Body>
        </View>
      ) : statusQuery.isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {formatCatchUpActionError({
                reason: statusQuery.error.reason ?? 'refused',
                retryAfterSeconds: statusQuery.error.retryAfterSeconds,
              })}
            </Body>
          </Banner>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              onPress={() => void statusQuery.refetch()}
            />
          </View>
        </View>
      ) : status ? (
        <View style={{ gap: 10 }}>
          {status.reason === 'redacted' ? (
            <Banner tone="warn">
              <Body tone="warning">{t('meetings.detail.catchUp.blocked.redacted')}</Body>
            </Banner>
          ) : (
            <>
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.catchUp.yourItemsTitle', { count: String(yourItems.length) })}
                </Text>
                <Body tone="muted">{t('meetings.detail.catchUp.yourItemsHint')}</Body>
                {yourItems.length === 0 ? (
                  <Body tone="muted">{t('meetings.detail.catchUp.yourItemsEmpty')}</Body>
                ) : (
                  <View style={{ gap: 8 }}>
                    {yourItems.map((item) => {
                      const urgency = classifyCatchUpItemUrgency(item, todayIso);
                      const dueLabel = item.whenDate ?? item.when;
                      return (
                        <View
                          key={item.itemId}
                          style={{
                            borderWidth: 1,
                            borderColor: palette.border,
                            borderRadius: 10,
                            padding: 10,
                            backgroundColor: palette.background,
                            gap: 6,
                          }}
                        >
                          <Body>{item.title}</Body>
                          <View style={styles.actionsRow}>
                            <Badge
                              label={
                                item.status === 'accepted'
                                  ? t('meetings.detail.catchUp.itemAccepted')
                                  : t('meetings.detail.catchUp.itemSuggested')
                              }
                              tone={item.status === 'accepted' ? 'success' : 'info'}
                            />
                            {urgency === 'overdue' ? (
                              <Badge
                                label={t('meetings.detail.catchUp.urgencyOverdue')}
                                tone="danger"
                              />
                            ) : urgency === 'today' ? (
                              <Badge
                                label={t('meetings.detail.catchUp.urgencyToday')}
                                tone="warn"
                              />
                            ) : null}
                            {dueLabel ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {`${t('meetings.detail.catchUp.duePrefix')}: ${dueLabel}`}
                              </Text>
                            ) : null}
                            {item.who ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>{item.who}</Text>
                            ) : null}
                          </View>
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>

              <View
                style={{
                  borderTopWidth: 1,
                  borderTopColor: palette.border,
                  paddingTop: 10,
                  gap: 8,
                }}
              >
                <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                  {t('meetings.detail.catchUp.vyHeading')}
                </Text>

                {canRunVy ? (
                  <View style={{ gap: 6 }}>
                    {estimateCost ? (
                      <Body tone="muted">
                        {t('meetings.detail.catchUp.vyEstimateCost', { cost: estimateCost })}
                      </Body>
                    ) : estimateTokens !== null && estimateTokens > 0 ? (
                      <Body tone="muted">
                        {t('meetings.detail.catchUp.vyEstimateTokens', {
                          tokens: formatNumberForLocale(estimateTokens, locale),
                        })}
                      </Body>
                    ) : null}
                    <View style={styles.actionsRow}>
                      <PrimaryButton
                        label={
                          vyLoading
                            ? t('meetings.detail.catchUp.vyRunning')
                            : vyAnswer
                              ? t('meetings.detail.catchUp.vyAgain')
                              : t('meetings.detail.catchUp.vyButton')
                        }
                        busy={vyLoading}
                        disabled={vyLoading || isReadOnly}
                        onPress={() => void handleRunCatchUp()}
                      />
                      {vyAnswer ? (
                        <SecondaryButton
                          label={t('meetings.detail.catchUp.hide')}
                          disabled={vyLoading}
                          onPress={() => {
                            setVyAnswer(null);
                            setVyError(null);
                          }}
                        />
                      ) : null}
                    </View>
                  </View>
                ) : blockedMessage ? (
                  <Banner tone="info">
                    <Body tone="muted">{blockedMessage}</Body>
                  </Banner>
                ) : null}

                {vyError ? (
                  <Banner tone="danger">
                    <Body tone="danger">{vyError}</Body>
                  </Banner>
                ) : null}

                {vyAnswer ? (
                  vyAnswer.state === 'failed' ? (
                    <Banner tone="danger">
                      <Body tone="danger">
                        {`${t('meetings.detail.catchUp.failed')} ${t(catchUpRunErrorCodeKey(vyAnswer.errorCode))}`}
                      </Body>
                    </Banner>
                  ) : vyAnswer.state === 'none' ? (
                    <Banner tone="info">
                      <Body tone="muted">{t('meetings.detail.catchUp.empty')}</Body>
                    </Banner>
                  ) : (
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
                      <View style={styles.actionsRow}>
                        <Badge label={t('meetings.detail.catchUp.vyBadge')} tone="warn" />
                      </View>
                      <Body tone="muted">{t('meetings.detail.catchUp.vyTaintedNote')}</Body>
                      {vyAnswer.lines.map((line, idx) => (
                        <View
                          key={`${idx}-${line.cite.kind === 'decision' ? line.cite.index : line.cite.itemId}`}
                          style={{ gap: 4 }}
                        >
                          <Body>{`- ${line.text}`}</Body>
                          <View style={{ alignSelf: 'flex-start' }}>
                            <Badge
                              label={
                                line.cite.kind === 'decision'
                                  ? t('meetings.detail.catchUp.citeDecision', {
                                      index: String(line.cite.index),
                                    })
                                  : t('meetings.detail.catchUp.citeItem')
                              }
                              tone="info"
                            />
                          </View>
                        </View>
                      ))}
                      {vyAnswer.dropped > 0 ? (
                        <Body tone="muted">
                          {t('meetings.detail.catchUp.dropped', {
                            count: String(vyAnswer.dropped),
                          })}
                        </Body>
                      ) : null}
                    </View>
                  )
                ) : null}
              </View>

              {hasShareable ? (
                <View style={{ gap: 8 }}>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.detail.catchUp.copyButton')}
                      onPress={() => void handleCopyOrShare('copy')}
                    />
                    <SecondaryButton
                      label={t('meetings.detail.catchUp.shareButton')}
                      onPress={() => void handleCopyOrShare('share')}
                    />
                  </View>
                  {shareFeedback ? (
                    <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                      <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {shareFeedback.text}
                      </Body>
                    </Banner>
                  ) : null}
                </View>
              ) : null}
            </>
          )}
        </View>
      ) : null}
    </View>
  );
}
