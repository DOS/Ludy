// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible metered @Vy Mobile End-of-Day Wrap-Up card for Teamwork -> My Work (Wave 35C Slice 3, Refs #10841).
// Strictly @Vy branding, explicit tainted-AI vs deterministic AI-off notices, 100% deterministic local fallback
// when Notes is disabled or offline, human-confirmed 1-tap rollover / draft timesheet submit / standup share,
// and (serverUrl, orgId, userId, date) encrypted offline cache.

import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Clipboard, Pressable, Share, Text, View } from 'react-native';
import { deviceCrypto } from '../../platform/crypto.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
import { clientFor, session, t, teamworkEodCache } from '../../runtime.ts';
import { Badge, Banner, Body, PrimaryButton, SecondaryButton } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type { CachedMyWorkSnapshot } from './cache.ts';
import type { CachedEodUnfinishedItem, CachedTeamworkEodSnapshot } from './eod-cache.ts';
import {
  applyEodItemRolledOverToSnapshot,
  buildLocalDeterministicEodWrapup,
  buildStandupShareMessage,
  canSubmitDraftTimesheet,
  eodAiStateHintKey,
  isEodAiTainted,
  loadDailyReviewFromServer,
  rolloverEodItemOnServer,
  shouldAutoExpandEodCard,
  submitDraftTimesheetOnServer,
  toCachedEodSnapshot,
  type EodTimesheetSummary,
} from './eod-wrapup-model.ts';
import { canUseTeamwork } from './model.ts';
import type { TeamworkFeedbackBanner } from './MyWorkMobileView.tsx';
import { formatHoursLabel } from './time-model.ts';

export interface VyEodWrapupCardProps {
  serverUrl: string;
  orgId: string | null;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  timeZone: string;
  todayIso: string;
  isActiveTab: boolean;
  isOfflineOrReadOnly: boolean;
  notesModuleDisabled: boolean;
  myWorkSnapshot: CachedMyWorkSnapshot | null;
  timesheetSummary: EodTimesheetSummary;
  pendingTimeCount: number;
  isTimerRunning: boolean;
  sharePort?: SharePort;
  onItemRolledOver?: (event: {
    kind: 'todo' | 'task';
    id: string;
    dueOn: string;
    dueIso: string | null;
  }) => void;
  onTimesheetSubmitted?: () => void;
}

export function VyEodWrapupCard(props: VyEodWrapupCardProps) {
  const {
    serverUrl,
    orgId,
    orgSlug,
    userId,
    role,
    locale,
    timeZone,
    todayIso,
    isActiveTab,
    isOfflineOrReadOnly,
    notesModuleDisabled,
    myWorkSnapshot,
    timesheetSummary,
    pendingTimeCount,
    isTimerRunning,
    onItemRolledOver,
    onTimesheetSubmitted,
  } = props;
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const allowed = canUseTeamwork(role);

  const defaultSharePort = useMemo(
    () =>
      createSharePort({
        setClipboardString: (text) => Clipboard.setString(text),
        openShareSheet: (content) => Share.share(content),
        dismissedAction: Share.dismissedAction,
      }),
    [],
  );
  const sharePort = props.sharePort ?? defaultSharePort;

  const [expanded, setExpanded] = useState(() => shouldAutoExpandEodCard(new Date(), timeZone));
  const [cachedEod, setCachedEod] = useState<CachedTeamworkEodSnapshot | null>(null);
  const cachedEodRef = useRef<CachedTeamworkEodSnapshot | null>(null);
  cachedEodRef.current = cachedEod;
  const [hydratingCache, setHydratingCache] = useState(true);
  const [dailyReviewModuleOff, setDailyReviewModuleOff] = useState(false);
  const [rollingItemKey, setRollingItemKey] = useState<string | null>(null);
  const [submittingDrafts, setSubmittingDrafts] = useState(false);
  const [sharingStandup, setSharingStandup] = useState(false);
  const [copyingStandup, setCopyingStandup] = useState(false);
  const [feedback, setFeedback] = useState<TeamworkFeedbackBanner | null>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeScopeRef = useRef({ serverUrl, orgId, orgSlug, userId, todayIso });
  activeScopeRef.current = { serverUrl, orgId, orgSlug, userId, todayIso };

  const isScopeStillActive = useCallback((): boolean => {
    if (!mountedRef.current) return false;
    const cur = session.state();
    if (cur.status !== 'active') return false;
    if (cur.serverUrl !== serverUrl || cur.orgSlug !== orgSlug) return false;
    if (userId !== null) {
      const bound = session.boundUserId();
      if (bound !== null && bound !== userId) return false;
    }
    return (
      activeScopeRef.current.serverUrl === serverUrl &&
      activeScopeRef.current.orgId === orgId &&
      activeScopeRef.current.orgSlug === orgSlug &&
      activeScopeRef.current.userId === userId &&
      activeScopeRef.current.todayIso === todayIso
    );
  }, [serverUrl, orgId, orgSlug, userId, todayIso]);

  useEffect(() => {
    let cancelled = false;
    setCachedEod(null);
    setDailyReviewModuleOff(false);
    setFeedback(null);

    if (!allowed || !userId || notesModuleDisabled) {
      setHydratingCache(false);
      return;
    }

    setHydratingCache(true);
    void (async () => {
      try {
        const loaded = orgId
          ? await teamworkEodCache.load({ serverUrl, orgId, userId, date: todayIso })
          : await teamworkEodCache.loadByVerifiedSlug(serverUrl, orgSlug, userId, todayIso);
        if (!cancelled && isScopeStillActive()) {
          setCachedEod(loaded);
        }
      } finally {
        if (!cancelled) {
          setHydratingCache(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [allowed, notesModuleDisabled, serverUrl, orgId, orgSlug, userId, todayIso, isScopeStillActive]);

  const effectiveNotesOff = notesModuleDisabled || dailyReviewModuleOff;

  const eodQuery = useQuery({
    queryKey: [
      'teamwork',
      'vy-eod-wrapup',
      serverUrl,
      orgSlug,
      orgId ?? '',
      userId ?? '',
      todayIso,
      locale,
      timeZone,
    ],
    enabled:
      allowed &&
      Boolean(orgId && userId) &&
      isActiveTab &&
      expanded &&
      !isOfflineOrReadOnly &&
      !effectiveNotesOff,
    staleTime: 60_000,
    queryFn: async () => {
      const startEpoch = teamworkEodCache.epoch();
      const outcome = await loadDailyReviewFromServer({
        client,
        timeZone,
        date: todayIso,
        language: locale,
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!outcome.ok) {
        if (outcome.kind === 'module-disabled') {
          if (isScopeStillActive()) {
            setDailyReviewModuleOff(true);
            setCachedEod(null);
          }
          if (orgId && userId) {
            void teamworkEodCache.clearScope({ serverUrl, orgId, userId, date: todayIso });
          }
          return null;
        }
        if (outcome.kind === 'forbidden' || outcome.kind === 'auth') {
          if (isScopeStillActive()) {
            setCachedEod(null);
          }
          if (orgId && userId) {
            void teamworkEodCache.clearScope({ serverUrl, orgId, userId, date: todayIso });
          }
        }
        return null;
      }

      if (!isScopeStillActive()) return null;

      const snapshotWithoutVersion = toCachedEodSnapshot({
        serverUrl,
        orgId: orgId ?? '',
        orgSlug,
        userId: userId ?? '',
        timeZone,
        language: locale,
        date: todayIso,
        savedAt: Date.now(),
        data: outcome.value,
      });

      if (orgId && userId) {
        try {
          await teamworkEodCache.save(snapshotWithoutVersion, {
            expectedEpoch: startEpoch,
          });
        } catch {
          // Cache persistence is best-effort and must never mask fresh EOD wrap-up data.
        }
        // Always display fresh server data for the active epoch/scope even if cache persistence declines an oversized payload.
        if (teamworkEodCache.epoch() === startEpoch && isScopeStillActive()) {
          setCachedEod({ v: 1, ...snapshotWithoutVersion });
        }
      } else if (isScopeStillActive()) {
        setCachedEod({ v: 1, ...snapshotWithoutVersion });
      }
      return outcome.value;
    },
  });

  const localFallbackSnapshot = useMemo(
    () =>
      buildLocalDeterministicEodWrapup({
        serverUrl,
        orgId: orgId ?? '',
        orgSlug,
        userId: userId ?? '',
        timeZone,
        language: locale,
        todayIso,
        myWorkSnapshot,
        todayMinutes: timesheetSummary.todayMinutes,
        pendingTimeCount,
      }),
    [
      serverUrl,
      orgId,
      orgSlug,
      userId,
      timeZone,
      locale,
      todayIso,
      myWorkSnapshot,
      timesheetSummary.todayMinutes,
      pendingTimeCount,
    ],
  );

  const activeSnapshot: CachedTeamworkEodSnapshot =
    !effectiveNotesOff && cachedEod ? cachedEod : localFallbackSnapshot;

  const standupMessage = useMemo(
    () =>
      buildStandupShareMessage({
        standupDraft: activeSnapshot.standupDraft,
        todayMinutes: timesheetSummary.todayMinutes,
        pendingTimeCount,
        locale,
      }),
    [activeSnapshot.standupDraft, timesheetSummary.todayMinutes, pendingTimeCount, locale],
  );

  const handleRolloverItem = useCallback(
    async (item: CachedEodUnfinishedItem) => {
      if (!isScopeStillActive()) return;
      if (isOfflineOrReadOnly) {
        setFeedback({ tone: 'warn', text: t('teamwork.eod.rolloverOffline') });
        return;
      }
      const itemKey = `${item.kind}:${item.id}`;
      if (rollingItemKey !== null) return;
      setRollingItemKey(itemKey);
      setFeedback(null);
      const startEpoch = teamworkEodCache.epoch();
      try {
        const outcome = await rolloverEodItemOnServer({
          client,
          role,
          item,
          timeZone,
          crypto: deviceCrypto,
          onKernelError: (err) => void session.reportKernelError(err),
        });
        if (!isScopeStillActive()) return;
        if (!outcome.ok) {
          if (outcome.kind === 'conflict') {
            setFeedback({ tone: 'warn', text: t('teamwork.eod.rolloverConflict') });
            void eodQuery.refetch();
          } else if (outcome.kind === 'offline') {
            setFeedback({ tone: 'warn', text: t('teamwork.eod.rolloverOffline') });
          } else if (outcome.kind === 'mfa') {
            setFeedback({ tone: 'danger', text: t('teamwork.error.mfa') });
          } else if (outcome.kind === 'auth') {
            setFeedback({ tone: 'danger', text: t('teamwork.error.auth') });
          } else {
            setFeedback({ tone: 'danger', text: t('teamwork.eod.rolloverFailed') });
          }
          return;
        }

        const currentCached = cachedEodRef.current;
        if (currentCached) {
          const patched = applyEodItemRolledOverToSnapshot(currentCached, item.id, item.kind);
          setCachedEod(patched);
          if (orgId && userId) {
            const { v: _v, ...withoutVersion } = patched;
            void teamworkEodCache
              .save(withoutVersion, { expectedEpoch: startEpoch })
              .catch(() => undefined);
          }
        }

        onItemRolledOver?.({
          kind: item.kind,
          id: item.id,
          dueOn: outcome.value.dueOn,
          dueIso: outcome.value.dueIso,
        });

        setFeedback({
          tone: 'info',
          text: t('teamwork.eod.rolloverSuccess', {
            title: item.title,
            date: formatDateShort(outcome.value.dueOn, locale),
          }),
        });
        // Refetch server wrap-up so summary and standup draft stay aligned after rollover.
        void eodQuery.refetch();
      } finally {
        if (mountedRef.current) setRollingItemKey(null);
      }
    },
    [
      isOfflineOrReadOnly,
      rollingItemKey,
      client,
      role,
      timeZone,
      isScopeStillActive,
      eodQuery,
      orgId,
      userId,
      onItemRolledOver,
      locale,
    ],
  );

  const runSubmitDraftTimesheet = useCallback(async () => {
    if (!isScopeStillActive()) return;
    const canSubmit = canSubmitDraftTimesheet({
      draftEntryIds: timesheetSummary.draftEntryIds,
      isTimerRunning,
      isOfflineOrReadOnly,
      submitting: submittingDrafts,
    });
    if (!canSubmit) return;

    setSubmittingDrafts(true);
    setFeedback(null);
    try {
      const outcome = await submitDraftTimesheetOnServer({
        client,
        entryIds: timesheetSummary.draftEntryIds,
        timeZone,
        crypto: deviceCrypto,
        onBatchSubmitted: () => onTimesheetSubmitted?.(),
        onKernelError: (err) => void session.reportKernelError(err),
      });
      if (!isScopeStillActive()) return;
      if (!outcome.ok) {
        setFeedback({
          tone: 'danger',
          text:
            outcome.kind === 'mfa'
              ? t('teamwork.error.mfa')
              : outcome.kind === 'auth'
                ? t('teamwork.error.auth')
                : t('teamwork.eod.submitDraftsFailed'),
        });
        return;
      }
      setFeedback({
        tone: 'info',
        text: t('teamwork.eod.submitDraftsSuccess', {
          count: String(outcome.value.submittedCount),
        }),
      });
      onTimesheetSubmitted?.();
    } finally {
      if (mountedRef.current) setSubmittingDrafts(false);
    }
  }, [
    timesheetSummary.draftEntryIds,
    isTimerRunning,
    isOfflineOrReadOnly,
    submittingDrafts,
    client,
    timeZone,
    isScopeStillActive,
    onTimesheetSubmitted,
  ]);

  const confirmSubmitDraftTimesheet = useCallback(() => {
    const count = timesheetSummary.draftEntryIds.length;
    if (count === 0) return;
    Alert.alert(
      t('teamwork.eod.submitDraftsConfirmTitle'),
      t('teamwork.eod.submitDraftsConfirmBody', { count: String(count) }),
      [
        { text: t('teamwork.eod.submitDraftsCancel'), style: 'cancel' },
        {
          text: t('teamwork.eod.submitDraftsConfirmAction'),
          onPress: () => {
            void runSubmitDraftTimesheet();
          },
        },
      ],
    );
  }, [timesheetSummary.draftEntryIds.length, runSubmitDraftTimesheet]);

  const handleShareStandup = useCallback(async () => {
    if (!standupMessage || sharingStandup) return;
    setSharingStandup(true);
    try {
      const result = await sharePort.shareText({
        title: t('teamwork.eod.heading'),
        message: standupMessage,
      });
      if (!isScopeStillActive()) return;
      if (result === 'shared') {
        setFeedback({ tone: 'info', text: t('teamwork.eod.standupShared') });
      } else if (result === 'unavailable') {
        setFeedback({ tone: 'warn', text: t('teamwork.eod.standupShareUnavailable') });
      }
    } finally {
      if (mountedRef.current) setSharingStandup(false);
    }
  }, [standupMessage, sharingStandup, sharePort, isScopeStillActive]);

  const handleCopyStandup = useCallback(async () => {
    if (!standupMessage || copyingStandup) return;
    setCopyingStandup(true);
    try {
      const ok = await sharePort.copyText(standupMessage);
      if (!isScopeStillActive()) return;
      setFeedback({
        tone: ok ? 'info' : 'warn',
        text: ok
          ? t('teamwork.eod.standupCopied')
          : t('teamwork.eod.standupShareUnavailable'),
      });
    } finally {
      if (mountedRef.current) setCopyingStandup(false);
    }
  }, [standupMessage, copyingStandup, sharePort, isScopeStillActive]);

  if (!allowed) {
    return null;
  }

  const aiTainted = isEodAiTainted(activeSnapshot);
  const stateHintKey = eodAiStateHintKey(activeSnapshot.ai);
  const draftCount = timesheetSummary.draftEntryIds.length;
  const submitAllowed = canSubmitDraftTimesheet({
    draftEntryIds: timesheetSummary.draftEntryIds,
    isTimerRunning,
    isOfflineOrReadOnly,
    submitting: submittingDrafts,
  });
  const showInitialSpinner =
    expanded && !effectiveNotesOff && !cachedEod && (hydratingCache || eodQuery.isLoading);

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: palette.surface, borderColor: palette.border },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('teamwork.eod.toggleA11y')}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={[styles.row, { minHeight: 48 }]}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[styles.cardTitle, { color: palette.text }]}>
            {t('teamwork.eod.heading')}
          </Text>
          <View style={styles.actionsRow}>
            <Badge
              label={
                aiTainted
                  ? t('teamwork.eod.badgeAi')
                  : t('teamwork.eod.badgeDeterministic')
              }
              tone={aiTainted ? 'warn' : 'info'}
            />
            {pendingTimeCount > 0 ? (
              <Badge
                label={t('teamwork.eod.pendingTimeBadge', { count: String(pendingTimeCount) })}
                tone="warn"
              />
            ) : null}
          </View>
        </View>
        <Text style={[styles.buttonText, { color: palette.primary }]}>
          {expanded ? t('teamwork.eod.collapse') : t('teamwork.eod.expand')}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 10 }}>
          {showInitialSpinner ? (
            <View style={styles.row}>
              <ActivityIndicator accessibilityLabel={t('teamwork.eod.loading')} />
              <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
                {t('teamwork.eod.loading')}
              </Text>
            </View>
          ) : null}

          <Banner tone={aiTainted ? 'warn' : 'info'}>
            <Body tone={aiTainted ? 'warning' : 'muted'}>{t(stateHintKey)}</Body>
          </Banner>

          {feedback ? (
            <Banner tone={feedback.tone}>
              <Body
                tone={
                  feedback.tone === 'danger'
                    ? 'danger'
                    : feedback.tone === 'warn'
                      ? 'warning'
                      : 'normal'
                }
              >
                {feedback.text}
              </Body>
            </Banner>
          ) : null}

          {activeSnapshot.ai !== 'local' || myWorkSnapshot !== null ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.eod.statsLine', {
                done: String(activeSnapshot.counts.completedToday),
                unfinished: String(activeSnapshot.counts.unfinishedToday),
                overdue: String(activeSnapshot.counts.overdue),
              })}
            </Text>
          ) : null}

          {activeSnapshot.summary ? (
            <Text style={[styles.body, { color: palette.text }]}>{activeSnapshot.summary}</Text>
          ) : null}

          <View
            style={[
              styles.banner,
              { backgroundColor: palette.background, borderColor: palette.border, gap: 6 },
            ]}
          >
            <Text style={[styles.body, { color: palette.text, fontWeight: '600' }]}>
              {timesheetSummary.todayMinutes > 0
                ? t('teamwork.eod.hoursLoggedToday', {
                    hours: formatHoursLabel(timesheetSummary.todayMinutes, locale),
                  })
                : t('teamwork.eod.hoursZeroToday')}
            </Text>

            {draftCount > 0 ? (
              <View style={{ gap: 6 }}>
                <PrimaryButton
                  label={
                    submittingDrafts
                      ? t('teamwork.eod.submittingDrafts')
                      : t('teamwork.eod.submitDraftsButton', { count: String(draftCount) })
                  }
                  accessibilityLabel={t('teamwork.eod.submitDraftsA11y', {
                    count: String(draftCount),
                  })}
                  busy={submittingDrafts}
                  disabled={!submitAllowed}
                  onPress={confirmSubmitDraftTimesheet}
                />
                {isTimerRunning ? (
                  <Text style={[styles.meta, { color: palette.warning }]}>
                    {t('teamwork.eod.submitDraftsBlockedTimer')}
                  </Text>
                ) : isOfflineOrReadOnly ? (
                  <Text style={[styles.meta, { color: palette.warning }]}>
                    {t('teamwork.eod.submitDraftsBlockedOffline')}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>

          <View style={{ gap: 6 }}>
            <Text style={[styles.sectionTitle, { color: palette.text }]}>
              {t('teamwork.eod.unfinishedHeading', {
                count: String(activeSnapshot.unfinished.length),
              })}
            </Text>
            {activeSnapshot.unfinished.length === 0 ? (
              <Body tone="muted">
                {activeSnapshot.ai === 'local' && myWorkSnapshot === null
                  ? t('teamwork.eod.unfinishedUnavailable')
                  : t('teamwork.eod.unfinishedEmpty')}
              </Body>
            ) : (
              activeSnapshot.unfinished.map((item) => {
                const itemKey = `${item.kind}:${item.id}`;
                const isRolling = rollingItemKey === itemKey;
                const suggestedLabel = formatDateShort(item.suggestedDueOn, locale);
                return (
                  <View
                    key={itemKey}
                    style={[
                      styles.banner,
                      {
                        backgroundColor: palette.background,
                        borderColor: item.overdue ? palette.danger : palette.border,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={styles.row}>
                      <Text
                        style={[
                          styles.body,
                          { color: palette.text, flex: 1, fontWeight: '600' },
                        ]}
                      >
                        {item.title}
                      </Text>
                      <Badge
                        label={
                          item.kind === 'todo'
                            ? t('teamwork.item.personalBadge')
                            : t('teamwork.item.teamBadge')
                        }
                        tone={item.overdue ? 'danger' : 'info'}
                      />
                    </View>
                    {item.projectName || item.dueOn ? (
                      <Text style={[styles.meta, { color: palette.muted }]}>
                        {[
                          item.dueOn
                            ? t('teamwork.item.dueOn', {
                                date: formatDateShort(item.dueOn, locale),
                              })
                            : null,
                          item.projectName,
                        ]
                          .filter((part): part is string => Boolean(part))
                          .join(' | ')}
                      </Text>
                    ) : null}
                    <View style={styles.actionsRow}>
                      <SecondaryButton
                        label={
                          isRolling
                            ? t('teamwork.eod.movingTomorrow')
                            : t('teamwork.eod.moveTomorrowButton', { date: suggestedLabel })
                        }
                        accessibilityLabel={t('teamwork.eod.moveTomorrowA11y', {
                          title: item.title,
                          date: suggestedLabel,
                        })}
                        busy={isRolling}
                        disabled={isOfflineOrReadOnly || rollingItemKey !== null}
                        onPress={() => void handleRolloverItem(item)}
                      />
                    </View>
                  </View>
                );
              })
            )}
          </View>

          {activeSnapshot.tomorrowTop3.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.sectionTitle, { color: palette.text }]}>
                {t('teamwork.eod.top3Heading')}
              </Text>
              {activeSnapshot.tomorrowTop3.map((item, idx) => (
                <Text
                  key={`top3:${item.kind}:${item.id}`}
                  style={[styles.body, { color: palette.text }]}
                >
                  {`${idx + 1}. ${item.title}`}
                </Text>
              ))}
            </View>
          ) : null}

          {standupMessage ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.sectionTitle, { color: palette.text }]}>
                {t('teamwork.eod.standupHeading')}
              </Text>
              <Text
                selectable
                style={[
                  styles.meta,
                  {
                    color: palette.text,
                    backgroundColor: palette.background,
                    padding: 10,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: palette.border,
                  },
                ]}
              >
                {standupMessage}
              </Text>
              <View style={styles.actionsRow}>
                <PrimaryButton
                  label={
                    sharingStandup
                      ? t('teamwork.eod.sharingStandup')
                      : t('teamwork.eod.shareStandupButton')
                  }
                  busy={sharingStandup}
                  disabled={sharingStandup || copyingStandup}
                  onPress={() => void handleShareStandup()}
                />
                <SecondaryButton
                  label={
                    copyingStandup
                      ? t('teamwork.eod.copyingStandup')
                      : t('teamwork.eod.copyStandupButton')
                  }
                  busy={copyingStandup}
                  disabled={sharingStandup || copyingStandup}
                  onPress={() => void handleCopyStandup()}
                />
                {!isOfflineOrReadOnly && !effectiveNotesOff ? (
                  <SecondaryButton
                    label={t('teamwork.eod.refresh')}
                    busy={eodQuery.isRefetching}
                    onPress={() => void eodQuery.refetch()}
                  />
                ) : null}
              </View>
            </View>
          ) : null}

          <Text style={[styles.meta, { color: palette.muted }]}>
            {t('teamwork.eod.noWritesHint')}
          </Text>

          {!effectiveNotesOff && cachedEod ? (
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('teamwork.eod.cachedAt', {
                time: formatDateTimeShort(new Date(cachedEod.savedAt).toISOString(), locale),
              })}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
