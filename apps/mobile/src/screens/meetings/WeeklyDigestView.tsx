// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Weekly Digest ("Tóm tắt tuần") sub-tab on MeetingsListScreen (#9700, Refs #4889):
// 7/14/30-day deterministic numbered published decisions & open action items across readable
// meetings (100% usable with AI off), 1-tap share (strictly including Vy recap only when freshly
// generated for the current factsKey), and explicit opt-in metered Vy recap (never auto-run).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  Text,
  View,
} from 'react-native';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadWeeklyDigestFacts,
  loadWeeklyDigestStatus,
  runWeeklyDigestRecap,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildDigestNumberedLines,
  canViewWeeklyDigest,
  clearRevokedMeetingsQueries,
  DIGEST_DAYS,
  digestItemDueDate,
  digestItemOwner,
  formatAskEstimateCost,
  formatWeeklyDigestForShare,
  isDigestRecapStale,
  mapDigestBlockedReasonKey,
  mapDigestErrorCodeKey,
  openActionTaskStatusLabelKey,
  resolveDigestVyAvailability,
  safeMeetingErrorKey,
  type DigestAnswer,
  type DigestDays,
  type DigestFacts,
  type DigestNumberedLine,
  type DigestStatus,
} from './model.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface WeeklyDigestViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  sharePort?: SharePort;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

function isRevocationReason(
  reason: MeetingActionFailureReason | undefined,
): reason is 'module-disabled' | 'auth' {
  return reason === 'module-disabled' || reason === 'auth';
}

/**
 * Fail-closed user binding: an unbound session (`boundUserId() === null`) or a view rendered
 * without a user never counts as the same user (#10504).
 */
export function isDigestBoundUser(bound: string | null, userId: string | null): boolean {
  return bound !== null && userId !== null && bound === userId;
}

/**
 * Picks the revocation error (`module-disabled` | `auth`) from either digest query, so a
 * transient facts error (rate limit, offline) never shadows a revoked status read (#10504).
 */
export function pickDigestRevocationError<E extends { reason?: MeetingActionFailureReason }>(
  factsError: E | null | undefined,
  statusError: E | null | undefined,
): E | null {
  if (factsError && isRevocationReason(factsError.reason)) return factsError;
  if (statusError && isRevocationReason(statusError.reason)) return statusError;
  return null;
}

interface GroupedDigestMeeting {
  meetingId: string;
  title: string;
  date: string;
  lines: DigestNumberedLine[];
}

export function WeeklyDigestView(props: WeeklyDigestViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly = false,
    isActiveTab = true,
    sharePort,
    headerContent,
    onOpenMeeting,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const activeSharePort = useMemo<SharePort>(
    () =>
      sharePort ??
      createSharePort({
        openShareSheet: (content) => Share.share(content),
      }),
    [sharePort],
  );

  const [days, setDays] = useState<DigestDays>(7);
  const [recapBusy, setRecapBusy] = useState(false);
  const [recapAnswer, setRecapAnswer] = useState<DigestAnswer | null>(null);
  const [recapError, setRecapError] = useState<string | null>(null);
  const [sharingDigest, setSharingDigest] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);
  // Session state is not reactive: re-render on every session change so `sessionBound` (and the
  // query `enabled` flags) follow a user binding that lands after the first render.
  const [, setSessionTick] = useState(0);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const recapSeqRef = useRef(0);
  const shareSeqRef = useRef(0);
  const revokedErrRef = useRef<Error | null>(null);
  // Synchronous single-flight locks: React state updates land only on the next render, so two
  // taps in the same frame would otherwise both pass a `recapBusy` / `sharingDigest` check.
  const recapInFlightRef = useRef(false);
  const shareInFlightRef = useRef(false);

  function resetVyRecapState() {
    recapSeqRef.current += 1;
    recapInFlightRef.current = false;
    setRecapBusy(false);
    setRecapAnswer(null);
    setRecapError(null);
  }

  function resetShareState() {
    shareSeqRef.current += 1;
    shareInFlightRef.current = false;
    setSharingDigest(false);
    setShareFeedback(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    setDays(7);
    resetVyRecapState();
    resetShareState();
  }, [currentScope]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!mountedRef.current) return;
      setSessionTick((n) => n + 1);
      if (!isActiveBoundSession()) {
        revokedErrRef.current = null;
        resetVyRecapState();
        resetShareState();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  // Clear ephemeral Vy recap whenever the selected window changes.
  useEffect(() => {
    resetVyRecapState();
    setShareFeedback(null);
  }, [days]);

  // AI switched off: drop any Vy recap so Share can never carry it.
  useEffect(() => {
    if (!aiEnabled) {
      resetVyRecapState();
      setShareFeedback(null);
    }
  }, [aiEnabled]);

  const canView = canViewWeeklyDigest({ role });

  function isActiveBoundSession(): boolean {
    const cur = session.state();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isDigestBoundUser(session.boundUserId(), userId)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isActiveBoundSession();
  }

  // Online reads need a signed-in user bound to this active session; fail closed otherwise.
  const sessionBound = Boolean(userId) && isActiveBoundSession();

  function isSameTenantMountedEpoch(activeScope: string, startEpoch: number): boolean {
    return mountedRef.current && scopeRef.current === activeScope && isSameTenantSessionEpoch(startEpoch);
  }

  const factsQueryKey = useMemo(
    () => ['meetings', 'digest', serverUrl, orgSlug, userId ?? '', days] as const,
    [serverUrl, orgSlug, userId, days],
  );

  // `meetings.digest.facts` is an audited sensitive read; keep refetchOnWindowFocus disabled.
  const factsQuery = useQuery<DigestFacts, QueryReasonError>({
    queryKey: factsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (!isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadWeeklyDigestFacts(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantSessionEpoch(startEpoch)) void session.reportKernelError(err);
          },
        },
        { role, days },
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
    enabled: canView && sessionBound && !isReadOnly && isActiveTab,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const facts = factsQuery.data ?? null;
  const statusQueryKey = useMemo(
    () =>
      ['meetings', 'digest-status', serverUrl, orgSlug, userId ?? '', aiEnabled ? 'ai1' : 'ai0'] as const,
    [serverUrl, orgSlug, userId, aiEnabled],
  );

  const statusQuery = useQuery<DigestStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      if (!isSameTenantSessionEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      const outcome = await loadWeeklyDigestStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isSameTenantSessionEpoch(startEpoch)) void session.reportKernelError(err);
          },
        },
        { role, aiEnabled },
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
    enabled:
      canView &&
      sessionBound &&
      !isReadOnly &&
      isActiveTab &&
      aiEnabled &&
      Boolean(facts && !facts.empty),
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    // Inspect both queries: a non-revocation facts error must not hide a revoked status read.
    const revoked = pickDigestRevocationError(factsQuery.error, statusQuery.error);
    if (revoked && isRevocationReason(revoked.reason)) {
      if (revokedErrRef.current !== revoked) {
        revokedErrRef.current = revoked;
        void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
        clearRevokedMeetingsQueries(qc, {
          serverUrl,
          orgSlug,
          preserveQueryKey: revoked === factsQuery.error ? factsQueryKey : statusQueryKey,
        });
        onScopeRevoked?.(revoked.reason);
      }
    } else if (!factsQuery.error && !statusQuery.error) {
      revokedErrRef.current = null;
    }
  }, [
    factsQuery.error,
    statusQuery.error,
    serverUrl,
    orgSlug,
    userId,
    qc,
    factsQueryKey,
    statusQueryKey,
    onScopeRevoked,
  ]);

  const numberedLines = useMemo(() => buildDigestNumberedLines(facts), [facts]);
  const groupedMeetings = useMemo<GroupedDigestMeeting[]>(() => {
    const map = new Map<string, GroupedDigestMeeting>();
    for (const line of numberedLines) {
      const existing = map.get(line.meetingId);
      if (existing) {
        existing.lines.push(line);
      } else {
        map.set(line.meetingId, {
          meetingId: line.meetingId,
          title: line.meeting,
          date: line.date,
          lines: [line],
        });
      }
    }
    return [...map.values()];
  }, [numberedLines]);

  const digestStatus = aiEnabled ? (statusQuery.data ?? null) : null;
  const vyAvailability = resolveDigestVyAvailability({
    aiEnabled,
    isReadOnly,
    status: digestStatus,
  });
  const estimateCostText =
    vyAvailability.canSubmit
      ? formatAskEstimateCost(digestStatus?.estimate?.cost ?? null, locale)
      : null;
  const estimateTokens =
    vyAvailability.canSubmit && digestStatus?.estimate
      ? digestStatus.estimate.inputTokens + digestStatus.estimate.outputTokens
      : null;

  const recapIsStale = useMemo(
    () => isDigestRecapStale(recapAnswer, facts),
    [recapAnswer, facts],
  );

  const factsErrorReason = factsQuery.isError ? (factsQuery.error.reason ?? null) : null;
  const effectiveOffline = isReadOnly || factsErrorReason === 'offline';
  const canRetryOffline = !isReadOnly && factsErrorReason === 'offline';

  async function handleRunVyRecap() {
    if (
      !mountedRef.current ||
      !canView ||
      !userId ||
      effectiveOffline ||
      !aiEnabled ||
      !vyAvailability.canSubmit ||
      recapInFlightRef.current ||
      recapBusy ||
      !facts ||
      facts.empty
    ) {
      return;
    }

    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    recapInFlightRef.current = true;
    const activeScope = currentScope;
    const seq = ++recapSeqRef.current;
    setRecapBusy(true);
    setRecapError(null);
    setShareFeedback(null);

    try {
      const outcome = await runWeeklyDigestRecap(
        {
          client,
          isOffline: effectiveOffline,
          onKernelError: (err) => {
            if (isSameTenantSessionEpoch(startEpoch)) void session.reportKernelError(err);
          },
        },
        { role, days, aiEnabled },
      );

      if (!isSameTenantSessionEpoch(startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          if (isSameTenantMountedEpoch(activeScope, startEpoch)) {
            resetVyRecapState();
            resetShareState();
          }
          void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
          clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (isSameTenantMountedEpoch(activeScope, startEpoch) && recapSeqRef.current === seq) {
          if (outcome.reason === 'digest-busy' && outcome.retryAfterSeconds) {
            setRecapError(
              t('meetings.digest.error.busyWait', { seconds: String(outcome.retryAfterSeconds) }),
            );
          } else if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
            setRecapError(
              t('meetings.detail.error.rateLimitedWait', {
                seconds: String(outcome.retryAfterSeconds),
              }),
            );
          } else {
            setRecapError(t(safeMeetingErrorKey(outcome.reason)));
          }
          if (
            outcome.reason === 'digest-off' ||
            outcome.reason === 'ai-budget' ||
            outcome.reason === 'ai-stopped' ||
            outcome.reason === 'vy-not-allowed'
          ) {
            void statusQuery.refetch();
          }
        }
        return;
      }

      if (isSameTenantMountedEpoch(activeScope, startEpoch) && recapSeqRef.current === seq) {
        if (
          outcome.value.state === 'failed' &&
          (outcome.value.errorCode === 'AI_BUDGET_EXHAUSTED' ||
            outcome.value.errorCode === 'AI_STOPPED')
        ) {
          void statusQuery.refetch();
        }
        setRecapAnswer(outcome.value);
      }
    } finally {
      if (recapSeqRef.current === seq) {
        recapInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setRecapBusy(false);
        }
      }
    }
  }

  async function handleShareDigest() {
    if (
      !mountedRef.current ||
      shareInFlightRef.current ||
      sharingDigest ||
      !facts ||
      facts.empty ||
      numberedLines.length === 0
    ) {
      return;
    }
    const text = formatWeeklyDigestForShare({
      facts,
      // Vy recap is shared only while AI is on; the deterministic digest never depends on it.
      recap: aiEnabled ? recapAnswer : null,
      locale,
    });
    if (!text) return;

    const startEpoch = meetingsCache.epoch();
    shareInFlightRef.current = true;
    const activeScope = currentScope;
    const seq = ++shareSeqRef.current;
    setSharingDigest(true);
    setShareFeedback(null);

    try {
      const outcome = await copyOrShareQuoteText(
        text,
        activeSharePort,
        t('meetings.digest.shareTitle'),
      );
      if (!isSameTenantMountedEpoch(activeScope, startEpoch) || shareSeqRef.current !== seq) {
        return;
      }
      if (outcome === 'copied') {
        setShareFeedback({ tone: 'info', text: t('meetings.digest.shareCopied') });
      } else if (outcome === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.digest.shareShared') });
      } else if (outcome === 'unavailable') {
        setShareFeedback({ tone: 'danger', text: t('meetings.digest.shareUnavailable') });
      }
    } finally {
      if (shareSeqRef.current === seq) {
        shareInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSharingDigest(false);
        }
      }
    }
  }

  function handleRefresh() {
    if (!canView || isReadOnly) return;
    setShareFeedback(null);
    void factsQuery.refetch();
    if (aiEnabled && facts && !facts.empty) {
      void statusQuery.refetch();
    }
  }

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={canView && !isReadOnly && factsQuery.isFetching && !factsQuery.isPending}
            onRefresh={handleRefresh}
          />
        }
      >
        <View style={{ gap: 12 }}>
          {headerContent}

          <View style={{ gap: 4 }}>
            <SectionHeading>{t('meetings.digest.heading')}</SectionHeading>
            <Body tone="muted">{t('meetings.digest.hint')}</Body>
          </View>

          {!canView ? (
            <Banner tone="info">
              <Body tone="muted">{t('meetings.digest.viewerReadOnly')}</Body>
            </Banner>
          ) : effectiveOffline ? (
            <View style={{ gap: 8 }}>
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.digest.offline')}</Body>
              </Banner>
              {canRetryOffline ? (
                <SecondaryButton
                  label={t('meetings.digest.retry')}
                  busy={factsQuery.isFetching}
                  disabled={factsQuery.isFetching}
                  onPress={() => void factsQuery.refetch()}
                />
              ) : null}
            </View>
          ) : (
            <View style={{ gap: 12 }}>
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                  {t('meetings.digest.windowLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  {DIGEST_DAYS.map((option) => (
                    <ChoiceChip
                      key={option}
                      label={t('meetings.digest.daysOption', { count: String(option) })}
                      selected={days === option}
                      onPress={() => setDays(option)}
                    />
                  ))}
                  <SecondaryButton
                    label={t('meetings.refresh')}
                    busy={factsQuery.isFetching && !factsQuery.isPending}
                    onPress={handleRefresh}
                  />
                </View>
              </View>

              {factsQuery.isPending ? (
                <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
                  <ActivityIndicator accessibilityLabel={t('meetings.digest.loading')} />
                  <Body tone="muted">{t('meetings.digest.loading')}</Body>
                </View>
              ) : factsQuery.isError ? (
                <View style={{ gap: 8 }}>
                  <Banner tone="danger">
                    <Body tone="danger">
                      {factsErrorReason === 'rate-limited' && factsQuery.error.retryAfterSeconds
                        ? t('meetings.detail.error.rateLimitedWait', {
                            seconds: String(factsQuery.error.retryAfterSeconds),
                          })
                        : factsErrorReason === 'rate-limited' || factsErrorReason === 'kernel-step-up'
                          ? t(safeMeetingErrorKey(factsErrorReason))
                          : t('meetings.digest.error')}
                    </Body>
                  </Banner>
                  <SecondaryButton
                    label={t('meetings.digest.retry')}
                    onPress={() => void factsQuery.refetch()}
                  />
                </View>
              ) : facts && (facts.empty || numberedLines.length === 0) ? (
                <View style={{ gap: 8 }}>
                  <Banner tone="info">
                    <Body tone="muted">
                      {t('meetings.digest.empty', { count: String(days) })}
                    </Body>
                  </Banner>
                  {facts.cut ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.digest.cut')}
                    </Text>
                  ) : null}
                </View>
              ) : facts ? (
                <View style={{ gap: 12 }}>
                  <View style={styles.actionsRow}>
                    <SecondaryButton
                      label={t('meetings.digest.shareButton')}
                      busy={sharingDigest}
                      disabled={sharingDigest}
                      onPress={() => void handleShareDigest()}
                    />
                  </View>

                  {shareFeedback ? (
                    <Banner tone={shareFeedback.tone}>
                      <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {shareFeedback.text}
                      </Body>
                    </Banner>
                  ) : null}

                  {vyAvailability.showSection ? (
                    <View
                      style={[
                        styles.card,
                        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
                      ]}
                    >
                      <View style={styles.row}>
                        <SectionHeading>{t('meetings.digest.vyHeading')}</SectionHeading>
                        <Badge label={t('meetings.digest.vyAiBadge')} tone="info" />
                      </View>

                      {statusQuery.isPending ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                          <ActivityIndicator accessibilityLabel={t('meetings.digest.vyChecking')} />
                          <Body tone="muted">{t('meetings.digest.vyChecking')}</Body>
                        </View>
                      ) : statusQuery.isError ? (
                        <View style={{ gap: 8 }}>
                          <Banner tone="danger">
                            <Body tone="danger">
                              {statusQuery.error.reason === 'rate-limited' &&
                              statusQuery.error.retryAfterSeconds
                                ? t('meetings.detail.error.rateLimitedWait', {
                                    seconds: String(statusQuery.error.retryAfterSeconds),
                                  })
                                : statusQuery.error.reason
                                  ? t(safeMeetingErrorKey(statusQuery.error.reason))
                                  : t('meetings.digest.error')}
                            </Body>
                          </Banner>
                          {isRevocationReason(statusQuery.error.reason) ? null : (
                            <SecondaryButton
                              label={t('meetings.digest.retry')}
                              busy={statusQuery.isFetching}
                              disabled={statusQuery.isFetching}
                              onPress={() => void statusQuery.refetch()}
                            />
                          )}
                        </View>
                      ) : vyAvailability.blockedReason ? (
                        <Banner tone="info">
                          <Body tone="muted">
                            {t(mapDigestBlockedReasonKey(vyAvailability.blockedReason))}
                          </Body>
                        </Banner>
                      ) : (
                        <View style={{ gap: 8 }}>
                          {estimateCostText ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyEstimate', { cost: estimateCostText })}
                            </Text>
                          ) : estimateTokens !== null && estimateTokens > 0 ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyEstimateTokens', {
                                tokens: String(estimateTokens),
                              })}
                            </Text>
                          ) : null}

                          <View style={styles.actionsRow}>
                            <PrimaryButton
                              label={
                                recapBusy
                                  ? t('meetings.digest.vyRunning')
                                  : t('meetings.digest.vySubmit')
                              }
                              busy={recapBusy}
                              disabled={recapBusy || !vyAvailability.canSubmit}
                              onPress={() => void handleRunVyRecap()}
                            />
                            {recapAnswer ? (
                              <SecondaryButton
                                label={t('meetings.digest.vyClear')}
                                disabled={recapBusy}
                                onPress={() => {
                                  resetVyRecapState();
                                  setShareFeedback(null);
                                }}
                              />
                            ) : null}
                          </View>
                        </View>
                      )}

                      {recapError ? (
                        <Banner tone="danger">
                          <Body tone="danger">{recapError}</Body>
                        </Banner>
                      ) : null}

                      {recapAnswer ? (
                        recapAnswer.state === 'written' ? (
                          <View
                            style={[
                              styles.card,
                              {
                                padding: 12,
                                borderColor: palette.border,
                                backgroundColor: palette.background,
                                gap: 8,
                              },
                            ]}
                          >
                            <View style={styles.row}>
                              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                                {t('meetings.digest.vyAnswerTitle')}
                              </Text>
                              <Badge label={t('meetings.digest.vyAiBadge')} tone="info" />
                            </View>

                            {recapIsStale ? (
                              <Banner tone="warn">
                                <Body tone="warning">{t('meetings.digest.vyStale')}</Body>
                              </Banner>
                            ) : null}

                            {recapAnswer.sentences.map((sentence, idx) => (
                              <View key={`digest-sent-${idx}`} style={{ gap: 4 }}>
                                <Body>{sentence.text}</Body>
                                <Text style={[styles.meta, { color: palette.muted }]}>
                                  {t('meetings.digest.vyCites', {
                                    numbers: sentence.facts.join(', '),
                                  })}
                                </Text>
                              </View>
                            ))}

                            {recapAnswer.dropped > 0 ? (
                              <Text style={[styles.meta, { color: palette.muted }]}>
                                {t('meetings.digest.vyDropped', {
                                  count: String(recapAnswer.dropped),
                                })}
                              </Text>
                            ) : null}

                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.digest.vyPrivate')}
                            </Text>
                          </View>
                        ) : recapAnswer.state === 'failed' ? (
                          <Banner tone="danger">
                            <Body tone="danger">
                              {`${t('meetings.digest.vyFailed')} ${t(mapDigestErrorCodeKey(recapAnswer.errorCode))}`}
                            </Body>
                          </Banner>
                        ) : (
                          <Body tone="muted">{t('meetings.digest.vyNone')}</Body>
                        )
                      ) : null}
                    </View>
                  ) : null}

                  {groupedMeetings.map((meeting) => {
                    const meetingDateLabel = meeting.date
                      ? formatDateShort(meeting.date, locale)
                      : '';
                    return (
                      <View
                        key={meeting.meetingId}
                        style={[
                          styles.card,
                          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t('meetings.digest.openMeetingA11y', {
                            title: meeting.title,
                          })}
                          onPress={() => onOpenMeeting(meeting.meetingId)}
                          style={{
                            minHeight: 48,
                            justifyContent: 'center',
                            paddingVertical: 2,
                          }}
                        >
                          <Text style={[styles.cardTitle, { color: palette.primary }]}>
                            {meeting.title}
                          </Text>
                          {meetingDateLabel ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {meetingDateLabel}
                            </Text>
                          ) : null}
                        </Pressable>

                        <View style={{ gap: 6 }}>
                          {meeting.lines.map((line) => {
                            const item = line.item;
                            const ownerText = item ? digestItemOwner(item).trim() : '';
                            const dueRaw = item ? digestItemDueDate(item) : null;
                            const dueText = dueRaw ? formatDateShort(dueRaw, locale) : '';
                            return (
                              <Pressable
                                key={`fact-${line.n}`}
                                accessibilityRole="button"
                                accessibilityLabel={t('meetings.digest.openFactA11y', {
                                  number: String(line.n),
                                  title: meeting.title,
                                })}
                                onPress={() => onOpenMeeting(line.meetingId)}
                                style={{
                                  minHeight: 48,
                                  padding: 10,
                                  borderRadius: 10,
                                  borderWidth: 1,
                                  borderColor: palette.border,
                                  backgroundColor: palette.background,
                                  gap: 6,
                                }}
                              >
                                <View style={styles.actionsRow}>
                                  <Badge label={`#${line.n}`} tone="info" />
                                  <Badge
                                    label={
                                      line.kind === 'decision'
                                        ? t('meetings.digest.decisionBadge')
                                        : t('meetings.digest.openBadge')
                                    }
                                    tone={line.kind === 'decision' ? 'success' : 'warn'}
                                  />
                                  {item ? (
                                    item.assigned ? (
                                      item.taskStatus ? (
                                        <Badge
                                          label={t(openActionTaskStatusLabelKey(item.taskStatus))}
                                          tone="info"
                                        />
                                      ) : null
                                    ) : (
                                      <Badge
                                        label={t('meetings.digest.unassignedBadge')}
                                        tone="warn"
                                      />
                                    )
                                  ) : null}
                                </View>

                                <Text style={[styles.body, { color: palette.text }]}>
                                  {line.kind === 'decision'
                                    ? (line.rawDecision ?? line.text)
                                    : (item?.title ?? line.text)}
                                </Text>

                                {ownerText || dueText ? (
                                  <Text style={[styles.meta, { color: palette.muted }]}>
                                    {[
                                      ownerText,
                                      dueText
                                        ? t('meetings.digest.dueLabel', { date: dueText })
                                        : '',
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')}
                                  </Text>
                                ) : null}
                              </Pressable>
                            );
                          })}
                        </View>
                      </View>
                    );
                  })}

                  {facts.cut ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.digest.cut')}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          )}
        </View>
      </ScrollView>
    </View>
  );
}
