// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Personal Calendar & Digest Settings Modal:
// (1) Calendar Read-Events Toggle (calendar.connections + meetings.agenda.setReadEvents),
// (2) Personal Morning Briefing Schedule (meetings.morning.get + meetings.morning.set),
// (3) Personal Monday Weekly Digest Schedule (meetings.weekly.get + meetings.weekly.set) (issue #9769, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Modal, ScrollView, Text, View } from 'react-native';
import { normalizeServerUrl } from '../../config.ts';
import { externalBrowser } from '../../platform/browser.ts';
import { clientFor, meetingsCache, SERVER_POLICY, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  CheckboxRow,
  ChoiceChip,
  LinkButton,
  SecondaryButton,
  SectionHeading,
  Title,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { buildWebUrl, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  loadCalendarConnections,
  loadMorningNotice,
  loadWeeklyNotice,
  setCalendarReadEvents,
  setMorningNotice,
  setWeeklyNotice,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  buildCalendarSettingsWebPath,
  canToggleCalendarReadEvents,
  canUsePersonalMeetingSettings,
  clearRevokedMeetingsQueries,
  DEFAULT_NOTICE_TIME_ZONE,
  DIGEST_MINUTE_MAX,
  DIGEST_MINUTE_MIN,
  DIGEST_MINUTE_STEP,
  DIGEST_TIME_PRESETS,
  formatMinuteOfDay,
  MORNING_CONTENT_MODES,
  MORNING_DEFAULT_MINUTE,
  resolveDeviceTimeZone,
  safeMeetingErrorKey,
  stepDigestMinute,
  WEEKLY_DEFAULT_MINUTE,
  type CalendarConnectionItem,
  type CalendarConnectionProvider,
  type MorningContentMode,
  type MorningNoticeState,
  type WeeklyNoticeState,
} from './model.ts';

export interface MeetingsPersonalSettingsModalProps {
  visible: boolean;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  onClose: () => void;
  onScopeRevoked: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & { reason?: MeetingActionFailureReason };

interface FeedbackNotice {
  tone: 'info' | 'danger';
  text: string;
  reason?: MeetingActionFailureReason;
}

interface MorningPendingRetry {
  enabled: boolean;
  minute: number;
  content: MorningContentMode;
  vyLines: boolean;
}

interface WeeklyPendingRetry {
  enabled: boolean;
  minute: number;
}

function providerLabel(provider: CalendarConnectionProvider): string {
  if (provider === 'google') return t('meetings.settings.calendar.providerGoogle');
  if (provider === 'microsoft') return t('meetings.settings.calendar.providerMicrosoft');
  return t('meetings.settings.calendar.providerCaldav');
}

export function MeetingsPersonalSettingsModal(props: MeetingsPersonalSettingsModalProps) {
  const {
    visible,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly,
    onClose,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const canUseSettings = canUsePersonalMeetingSettings({ role });
  const deviceTimeZone = useMemo(() => resolveDeviceTimeZone(DEFAULT_NOTICE_TIME_ZONE), []);

  const [togglingConnectionId, setTogglingConnectionId] = useState<string | null>(null);
  const [calendarFeedback, setCalendarFeedback] = useState<FeedbackNotice | null>(null);
  const [openingWeb, setOpeningWeb] = useState(false);
  const [webFeedback, setWebFeedback] = useState<string | null>(null);

  const [savingMorning, setSavingMorning] = useState(false);
  const [morningFeedback, setMorningFeedback] = useState<FeedbackNotice | null>(null);
  const [morningTzRetry, setMorningTzRetry] = useState<MorningPendingRetry | null>(null);

  const [savingWeekly, setSavingWeekly] = useState(false);
  const [weeklyFeedback, setWeeklyFeedback] = useState<FeedbackNotice | null>(null);
  const [weeklyTzRetry, setWeeklyTzRetry] = useState<WeeklyPendingRetry | null>(null);
  const [useFallbackTimeZone, setUseFallbackTimeZone] = useState(false);

  const mountedRef = useRef(true);
  const togglingRef = useRef(false);
  const savingMorningRef = useRef(false);
  const savingWeeklyRef = useRef(false);
  const openingWebRef = useRef(false);
  const revokedRef = useRef(false);
  const calendarActionSeqRef = useRef(0);
  const morningActionSeqRef = useRef(0);
  const weeklyActionSeqRef = useRef(0);
  const webActionSeqRef = useRef(0);
  const userScopeKey = userId ?? '';
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userScopeKey}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userScopeKey}`;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onScopeRevokedRef = useRef(onScopeRevoked);
  onScopeRevokedRef.current = onScopeRevoked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function resetTransientState() {
    calendarActionSeqRef.current += 1;
    morningActionSeqRef.current += 1;
    weeklyActionSeqRef.current += 1;
    webActionSeqRef.current += 1;
    togglingRef.current = false;
    savingMorningRef.current = false;
    savingWeeklyRef.current = false;
    openingWebRef.current = false;
    setTogglingConnectionId(null);
    setCalendarFeedback(null);
    setOpeningWeb(false);
    setWebFeedback(null);
    setSavingMorning(false);
    setMorningFeedback(null);
    setMorningTzRetry(null);
    setSavingWeekly(false);
    setWeeklyFeedback(null);
    setWeeklyTzRetry(null);
  }

  useEffect(() => {
    resetTransientState();
  }, [visible, serverUrl, orgSlug, userId, isReadOnly]);

  useEffect(() => {
    if (visible) {
      revokedRef.current = false;
    }
  }, [visible, serverUrl, orgSlug, userId]);

  useEffect(() => {
    setUseFallbackTimeZone(false);
  }, [serverUrl, orgSlug, userId]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid && mountedRef.current) {
        resetTransientState();
        onCloseRef.current();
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

  function handleScopeRevoked(reason: 'module-disabled' | 'auth') {
    if (!mountedRef.current || revokedRef.current) return;
    revokedRef.current = true;
    void meetingsCache.clearScope({ serverUrl, orgSlug, userId });
    clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
    resetTransientState();
    onScopeRevokedRef.current(reason);
    onCloseRef.current();
  }

  const queriesEnabled = visible && canUseSettings && !isReadOnly;

  const calendarQueryKey = useMemo(
    () => ['meetings', 'calendar-connections', serverUrl, orgSlug, userScopeKey] as const,
    [serverUrl, orgSlug, userScopeKey],
  );
  const morningQueryKey = useMemo(
    () => ['meetings', 'morning-notice', serverUrl, orgSlug, userScopeKey] as const,
    [serverUrl, orgSlug, userScopeKey],
  );
  const weeklyQueryKey = useMemo(
    () => ['meetings', 'weekly-notice', serverUrl, orgSlug, userScopeKey] as const,
    [serverUrl, orgSlug, userScopeKey],
  );

  const calendarQuery = useQuery<CalendarConnectionItem[], QueryReasonError>({
    queryKey: calendarQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      const outcome = await loadCalendarConnections(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          mountedRef.current &&
          (outcome.reason === 'module-disabled' || outcome.reason === 'auth')
        ) {
          handleScopeRevoked(outcome.reason);
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: queriesEnabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const morningQuery = useQuery<MorningNoticeState, QueryReasonError>({
    queryKey: morningQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      const outcome = await loadMorningNotice(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          mountedRef.current &&
          (outcome.reason === 'module-disabled' || outcome.reason === 'auth')
        ) {
          handleScopeRevoked(outcome.reason);
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: queriesEnabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  const weeklyQuery = useQuery<WeeklyNoticeState, QueryReasonError>({
    queryKey: weeklyQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = scopeRef.current;
      const outcome = await loadWeeklyNotice(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { role },
      );
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        if (
          mountedRef.current &&
          (outcome.reason === 'module-disabled' || outcome.reason === 'auth')
        ) {
          handleScopeRevoked(outcome.reason);
        }
        throw Object.assign(new Error(outcome.reason), { reason: outcome.reason });
      }
      return outcome.value;
    },
    enabled: queriesEnabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  async function handleOpenCalendarWeb() {
    if (openingWebRef.current) return;
    openingWebRef.current = true;
    const seq = ++webActionSeqRef.current;
    const activeScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    setWebFeedback(null);

    try {
      const url = buildWebUrl(serverUrl, orgSlug, buildCalendarSettingsWebPath(), SERVER_POLICY);
      const allowedOrigin = normalizeServerUrl(serverUrl);
      if (!url || !allowedOrigin) {
        setWebFeedback(t('meetings.settings.calendar.webError'));
        return;
      }
      setOpeningWeb(true);
      const ok = await externalBrowser.openWeb(url, allowedOrigin);
      if (
        !ok &&
        mountedRef.current &&
        scopeRef.current === activeScope &&
        webActionSeqRef.current === seq &&
        meetingsCache.epoch() === startEpoch
      ) {
        setWebFeedback(t('meetings.settings.calendar.webError'));
      }
    } catch {
      if (
        mountedRef.current &&
        scopeRef.current === activeScope &&
        webActionSeqRef.current === seq &&
        meetingsCache.epoch() === startEpoch
      ) {
        setWebFeedback(t('meetings.settings.calendar.webError'));
      }
    } finally {
      if (webActionSeqRef.current === seq) {
        openingWebRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setOpeningWeb(false);
        }
      }
    }
  }

  async function handleToggleReadEvents(connection: CalendarConnectionItem, nextEnabled: boolean) {
    if (!canUseSettings || isReadOnly || togglingRef.current || togglingConnectionId !== null) {
      return;
    }
    togglingRef.current = true;
    const seq = ++calendarActionSeqRef.current;
    const activeScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();

    try {
      setTogglingConnectionId(connection.id);
      setCalendarFeedback(null);
      const outcome = await setCalendarReadEvents(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          connectionId: connection.id,
          enabled: nextEnabled,
          role,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        calendarActionSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevoked(outcome.reason);
          return;
        }
        setCalendarFeedback({
          tone: 'danger',
          text: t(safeMeetingErrorKey(outcome.reason)),
          reason: outcome.reason,
        });
        if (
          outcome.reason === 'calendar-not-found' ||
          outcome.reason === 'calendar-not-active' ||
          outcome.reason === 'calendar-read-scope-missing'
        ) {
          void qc.invalidateQueries({
            queryKey: ['meetings', 'calendar-connections', serverUrl, orgSlug, userScopeKey],
          });
        }
        return;
      }

      qc.setQueryData<CalendarConnectionItem[]>(calendarQueryKey, (prev) =>
        prev
          ? prev.map((entry) =>
              entry.id === outcome.value.connectionId
                ? { ...entry, readEvents: outcome.value.readEvents }
                : entry,
            )
          : prev,
      );
      void Promise.all([
        qc.invalidateQueries({ queryKey: ['meetings', 'today', serverUrl, orgSlug, userScopeKey] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'agenda', serverUrl, orgSlug, userScopeKey],
        }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug, userScopeKey] }),
        qc.invalidateQueries({
          queryKey: ['meetings', 'calendar-connections', serverUrl, orgSlug, userScopeKey],
        }),
      ]);
      setCalendarFeedback({
        tone: 'info',
        text: outcome.value.readEvents
          ? t('meetings.settings.calendar.savedOn')
          : t('meetings.settings.calendar.savedOff'),
      });
    } finally {
      if (calendarActionSeqRef.current === seq) {
        togglingRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setTogglingConnectionId(null);
        }
      }
    }
  }

  const morningState: MorningNoticeState = morningQuery.data ?? {
    enabled: false,
    minute: MORNING_DEFAULT_MINUTE,
    timeZone: useFallbackTimeZone ? DEFAULT_NOTICE_TIME_ZONE : deviceTimeZone,
    language: locale,
    content: 'count',
    vyLines: false,
  };

  async function handleSaveMorning(
    patch: Partial<MorningPendingRetry>,
    overrideTimeZone?: string,
  ) {
    if (!canUseSettings || isReadOnly || savingMorningRef.current || savingMorning) return;
    savingMorningRef.current = true;
    const nextEnabled = patch.enabled ?? morningState.enabled;
    const nextMinute = patch.minute ?? morningState.minute;
    const nextContent: MorningContentMode = patch.content ?? morningState.content;
    const nextVyLines =
      nextEnabled && nextContent === 'full'
        ? (patch.vyLines ?? morningState.vyLines)
        : false;
    const preferredZone = useFallbackTimeZone ? DEFAULT_NOTICE_TIME_ZONE : deviceTimeZone;
    const savedZone = morningQuery.data?.enabled ? morningQuery.data.timeZone : null;
    const targetZone = overrideTimeZone ?? savedZone ?? preferredZone;

    const seq = ++morningActionSeqRef.current;
    const activeScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();

    try {
      setSavingMorning(true);
      setMorningFeedback(null);
      setMorningTzRetry(null);
      const outcome = await setMorningNotice(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          enabled: nextEnabled,
          minute: nextMinute,
          timeZone: targetZone,
          language: locale,
          content: nextContent,
          vyLines: nextVyLines,
          role,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        morningActionSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevoked(outcome.reason);
          return;
        }
        setMorningFeedback({
          tone: 'danger',
          text: t(safeMeetingErrorKey(outcome.reason)),
          reason: outcome.reason,
        });
        if (outcome.reason === 'time-zone-not-served') {
          setMorningTzRetry({
            enabled: nextEnabled,
            minute: nextMinute,
            content: nextContent,
            vyLines: nextVyLines,
          });
        }
        return;
      }

      if (overrideTimeZone === DEFAULT_NOTICE_TIME_ZONE) {
        setUseFallbackTimeZone(true);
      }
      qc.setQueryData<MorningNoticeState>(morningQueryKey, outcome.value);
      setMorningFeedback({
        tone: 'info',
        text: outcome.value.enabled
          ? t('meetings.settings.morning.savedOn')
          : t('meetings.settings.morning.savedOff'),
      });
    } finally {
      if (morningActionSeqRef.current === seq) {
        savingMorningRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSavingMorning(false);
        }
      }
    }
  }

  const weeklyState: WeeklyNoticeState = weeklyQuery.data ?? {
    enabled: false,
    minute: WEEKLY_DEFAULT_MINUTE,
    timeZone: useFallbackTimeZone ? DEFAULT_NOTICE_TIME_ZONE : deviceTimeZone,
    language: locale,
  };

  async function handleSaveWeekly(
    patch: Partial<WeeklyPendingRetry>,
    overrideTimeZone?: string,
  ) {
    if (!canUseSettings || isReadOnly || savingWeeklyRef.current || savingWeekly) return;
    savingWeeklyRef.current = true;
    const nextEnabled = patch.enabled ?? weeklyState.enabled;
    const nextMinute = patch.minute ?? weeklyState.minute;
    const preferredZone = useFallbackTimeZone ? DEFAULT_NOTICE_TIME_ZONE : deviceTimeZone;
    const savedZone = weeklyQuery.data?.enabled ? weeklyQuery.data.timeZone : null;
    const targetZone = overrideTimeZone ?? savedZone ?? preferredZone;

    const seq = ++weeklyActionSeqRef.current;
    const activeScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();

    try {
      setSavingWeekly(true);
      setWeeklyFeedback(null);
      setWeeklyTzRetry(null);
      const outcome = await setWeeklyNotice(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          enabled: nextEnabled,
          minute: nextMinute,
          timeZone: targetZone,
          language: locale,
          role,
        },
      );
      if (
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        weeklyActionSeqRef.current !== seq ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        return;
      }
      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          handleScopeRevoked(outcome.reason);
          return;
        }
        setWeeklyFeedback({
          tone: 'danger',
          text: t(safeMeetingErrorKey(outcome.reason)),
          reason: outcome.reason,
        });
        if (outcome.reason === 'time-zone-not-served') {
          setWeeklyTzRetry({
            enabled: nextEnabled,
            minute: nextMinute,
          });
        }
        return;
      }

      if (overrideTimeZone === DEFAULT_NOTICE_TIME_ZONE) {
        setUseFallbackTimeZone(true);
      }
      qc.setQueryData<WeeklyNoticeState>(weeklyQueryKey, outcome.value);
      setWeeklyFeedback({
        tone: 'info',
        text: outcome.value.enabled
          ? t('meetings.settings.weekly.savedOn')
          : t('meetings.settings.weekly.savedOff'),
      });
    } finally {
      if (weeklyActionSeqRef.current === seq) {
        savingWeeklyRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSavingWeekly(false);
        }
      }
    }
  }

  const isSaving = togglingConnectionId !== null || savingMorning || savingWeekly;

  function handleRequestClose() {
    if (
      isSaving ||
      togglingRef.current ||
      savingMorningRef.current ||
      savingWeeklyRef.current
    ) {
      return;
    }
    onClose();
  }

  const morningControlsDisabled = isReadOnly || savingMorning || morningQuery.isPending;
  const weeklyControlsDisabled = isReadOnly || savingWeekly || weeklyQuery.isPending;
  const connections = calendarQuery.data ?? [];

  return (
    <Modal animationType="slide" visible={visible} onRequestClose={handleRequestClose}>
      <View style={{ flex: 1, backgroundColor: palette.background }}>
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.row}>
            <View style={{ flex: 1, gap: 4 }}>
              <Title>{t('meetings.settings.modalTitle')}</Title>
              <Body tone="muted">{t('meetings.settings.modalSubtitle')}</Body>
            </View>
            <LinkButton
              label={t('meetings.settings.close')}
              disabled={isSaving}
              onPress={handleRequestClose}
            />
          </View>

          {!canUseSettings ? (
            <View style={{ gap: 12 }}>
              <Banner tone="info">
                <Body tone="muted">{t('meetings.settings.viewerReadOnly')}</Body>
              </Banner>
              <SecondaryButton
                label={t('meetings.settings.close')}
                disabled={isSaving}
                onPress={handleRequestClose}
              />
            </View>
          ) : (
            <View style={{ gap: 16 }}>
              {isReadOnly ? (
                <Banner tone="warn">
                  <Body tone="warning">{t('meetings.settings.offlineReadOnly')}</Body>
                </Banner>
              ) : null}

              {webFeedback ? (
                <Banner tone="danger">
                  <Body tone="danger">{webFeedback}</Body>
                </Banner>
              ) : null}

              {/* Card 1: Calendar Read-Events Toggle */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface },
                ]}
              >
                <SectionHeading>{t('meetings.settings.calendar.heading')}</SectionHeading>
                <Body tone="muted">{t('meetings.settings.calendar.privacyCopy')}</Body>

                {calendarFeedback ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone={calendarFeedback.tone}>
                      <Body tone={calendarFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                        {calendarFeedback.text}
                      </Body>
                    </Banner>
                    {calendarFeedback.reason === 'calendar-not-active' ||
                    calendarFeedback.reason === 'calendar-read-scope-missing' ? (
                      <SecondaryButton
                        label={t('meetings.settings.calendar.openWeb')}
                        disabled={openingWeb}
                        onPress={() => void handleOpenCalendarWeb()}
                      />
                    ) : null}
                  </View>
                ) : null}

                {calendarQuery.isPending && !isReadOnly ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                    <ActivityIndicator
                      accessibilityLabel={t('meetings.settings.calendar.loading')}
                    />
                    <Body tone="muted">{t('meetings.settings.calendar.loading')}</Body>
                  </View>
                ) : calendarQuery.isError ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t(safeMeetingErrorKey(calendarQuery.error.reason ?? 'refused'))}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.today.retry')}
                      disabled={isReadOnly || calendarQuery.isFetching}
                      onPress={() => {
                        if (!isReadOnly && !calendarQuery.isFetching) {
                          void calendarQuery.refetch();
                        }
                      }}
                    />
                  </View>
                ) : isReadOnly && calendarQuery.data === undefined ? (
                  <Body tone="muted">{t('meetings.settings.offlineReadOnly')}</Body>
                ) : connections.length === 0 ? (
                  <View style={{ gap: 10 }}>
                    <Body tone="muted">{t('meetings.settings.calendar.empty')}</Body>
                    <SecondaryButton
                      label={t('meetings.settings.calendar.openWeb')}
                      disabled={openingWeb}
                      onPress={() => void handleOpenCalendarWeb()}
                    />
                  </View>
                ) : (
                  <View style={{ gap: 10 }}>
                    {connections.map((conn) => {
                      const canToggle = canToggleCalendarReadEvents(conn);
                      const isExpired = conn.status === 'expired';
                      const isCaldav = conn.provider === 'caldav';
                      const title = conn.displayName
                        ? `${providerLabel(conn.provider)}: ${conn.displayName}`
                        : providerLabel(conn.provider);

                      return (
                        <View
                          key={conn.id}
                          style={[
                            styles.card,
                            {
                              borderColor: palette.border,
                              backgroundColor: palette.background,
                              padding: 12,
                            },
                          ]}
                        >
                          <View style={styles.row}>
                            <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                              {title}
                            </Text>
                            <Badge
                              label={
                                isExpired
                                  ? t('meetings.settings.calendar.statusExpired')
                                  : t('meetings.settings.calendar.statusActive')
                              }
                              tone={isExpired ? 'warn' : 'success'}
                            />
                          </View>

                          {canToggle ? (
                            <CheckboxRow
                              label={t('meetings.settings.calendar.readEventsToggle')}
                              checked={conn.readEvents}
                              disabled={isReadOnly || togglingConnectionId !== null}
                              onToggle={() => void handleToggleReadEvents(conn, !conn.readEvents)}
                            />
                          ) : (
                            <View style={{ gap: 8 }}>
                              <Body tone="muted">
                                {isCaldav
                                  ? t('meetings.settings.calendar.caldavNote')
                                  : isExpired
                                    ? t('meetings.settings.calendar.expiredNote')
                                    : t('meetings.settings.calendar.needsScopeNote')}
                              </Body>
                              <SecondaryButton
                                label={t('meetings.settings.calendar.openWeb')}
                                disabled={openingWeb}
                                onPress={() => void handleOpenCalendarWeb()}
                              />
                            </View>
                          )}
                        </View>
                      );
                    })}
                  </View>
                )}
              </View>

              {/* Card 2: Morning Briefing Schedule */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface },
                ]}
              >
                <SectionHeading>{t('meetings.settings.morning.heading')}</SectionHeading>
                <Body tone="muted">{t('meetings.settings.morning.hint')}</Body>

                {morningQuery.isError ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t(safeMeetingErrorKey(morningQuery.error.reason ?? 'refused'))}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.today.retry')}
                      disabled={isReadOnly || morningQuery.isFetching}
                      onPress={() => {
                        if (!isReadOnly && !morningQuery.isFetching) {
                          void morningQuery.refetch();
                        }
                      }}
                    />
                  </View>
                ) : (
                  <View style={{ gap: 10 }}>
                    <CheckboxRow
                      label={t('meetings.settings.morning.enableLabel')}
                      checked={morningState.enabled}
                      disabled={morningControlsDisabled}
                      onToggle={() =>
                        void handleSaveMorning({
                          enabled: !morningState.enabled,
                          ...(!morningState.enabled ? {} : { vyLines: false }),
                        })
                      }
                    />

                    {morningState.enabled ? (
                      <View style={{ gap: 10 }}>
                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {t('meetings.settings.timeSelected', {
                              time: formatMinuteOfDay(morningState.minute),
                            })}
                          </Text>
                          <View style={styles.actionsRow}>
                            <SecondaryButton
                              label={t('meetings.settings.timeMinus15')}
                              accessibilityLabel={t('meetings.settings.timeMinus15A11y')}
                              disabled={
                                morningControlsDisabled ||
                                morningState.minute <= DIGEST_MINUTE_MIN
                              }
                              onPress={() =>
                                void handleSaveMorning({
                                  enabled: true,
                                  minute: stepDigestMinute(
                                    morningState.minute,
                                    -DIGEST_MINUTE_STEP,
                                  ),
                                })
                              }
                            />
                            <SecondaryButton
                              label={t('meetings.settings.timePlus15')}
                              accessibilityLabel={t('meetings.settings.timePlus15A11y')}
                              disabled={
                                morningControlsDisabled ||
                                morningState.minute >= DIGEST_MINUTE_MAX
                              }
                              onPress={() =>
                                void handleSaveMorning({
                                  enabled: true,
                                  minute: stepDigestMinute(
                                    morningState.minute,
                                    DIGEST_MINUTE_STEP,
                                  ),
                                })
                              }
                            />
                          </View>
                        </View>

                        <View
                          accessibilityLabel={t('meetings.settings.presetsLabel')}
                          style={styles.actionsRow}
                        >
                          {DIGEST_TIME_PRESETS.map((preset) => (
                            <ChoiceChip
                              key={`morning-${preset}`}
                              label={formatMinuteOfDay(preset)}
                              selected={morningState.minute === preset}
                              disabled={morningControlsDisabled}
                              onPress={() =>
                                void handleSaveMorning({ enabled: true, minute: preset })
                              }
                            />
                          ))}
                        </View>

                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.settings.timezoneReadout', {
                            zone: morningState.timeZone || deviceTimeZone,
                          })}
                        </Text>

                        <View
                          style={{
                            borderTopWidth: 1,
                            borderTopColor: palette.border,
                            paddingTop: 10,
                            gap: 8,
                          }}
                        >
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {t('meetings.settings.morning.contentHeading')}
                          </Text>
                          <View style={styles.actionsRow}>
                            {MORNING_CONTENT_MODES.map((mode) => (
                              <ChoiceChip
                                key={`morning-mode-${mode}`}
                                label={
                                  mode === 'full'
                                    ? t('meetings.settings.morning.contentFull')
                                    : t('meetings.settings.morning.contentCount')
                                }
                                selected={morningState.content === mode}
                                disabled={morningControlsDisabled}
                                onPress={() =>
                                  void handleSaveMorning({
                                    enabled: true,
                                    content: mode,
                                    vyLines: mode === 'full' ? morningState.vyLines : false,
                                  })
                                }
                              />
                            ))}
                          </View>
                          <Body tone="muted">
                            {morningState.content === 'full'
                              ? t('meetings.settings.morning.contentFullHint')
                              : t('meetings.settings.morning.contentCountHint')}
                          </Body>

                          {morningState.content === 'full' ? (
                            <Banner tone="info">
                              <Body tone="muted">
                                {t('meetings.settings.morning.fullDisclosure')}
                              </Body>
                            </Banner>
                          ) : null}

                          <CheckboxRow
                            label={t('meetings.settings.morning.vyLinesLabel')}
                            checked={
                              morningState.enabled &&
                              morningState.content === 'full' &&
                              morningState.vyLines
                            }
                            disabled={
                              morningControlsDisabled ||
                              !morningState.enabled ||
                              morningState.content !== 'full'
                            }
                            onToggle={() =>
                              void handleSaveMorning({
                                enabled: true,
                                content: 'full',
                                vyLines: !morningState.vyLines,
                              })
                            }
                          />
                          <Text style={[styles.meta, { color: palette.muted }]}>
                            {t('meetings.settings.morning.vyLinesHint')}
                          </Text>
                        </View>
                      </View>
                    ) : null}

                    {morningFeedback ? (
                      <View style={{ gap: 8 }}>
                        <Banner tone={morningFeedback.tone}>
                          <Body tone={morningFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                            {morningFeedback.text}
                          </Body>
                        </Banner>
                        {morningTzRetry ? (
                          <SecondaryButton
                            label={t('meetings.settings.retryVietnamTimezone')}
                            disabled={morningControlsDisabled}
                            onPress={() =>
                              void handleSaveMorning(morningTzRetry, DEFAULT_NOTICE_TIME_ZONE)
                            }
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                )}
              </View>

              {/* Card 3: Monday Weekly Digest Schedule */}
              <View
                style={[
                  styles.card,
                  { borderColor: palette.border, backgroundColor: palette.surface },
                ]}
              >
                <SectionHeading>{t('meetings.settings.weekly.heading')}</SectionHeading>
                <Body tone="muted">{t('meetings.settings.weekly.hint')}</Body>

                {weeklyQuery.isError ? (
                  <View style={{ gap: 8 }}>
                    <Banner tone="danger">
                      <Body tone="danger">
                        {t(safeMeetingErrorKey(weeklyQuery.error.reason ?? 'refused'))}
                      </Body>
                    </Banner>
                    <SecondaryButton
                      label={t('meetings.today.retry')}
                      disabled={isReadOnly || weeklyQuery.isFetching}
                      onPress={() => {
                        if (!isReadOnly && !weeklyQuery.isFetching) {
                          void weeklyQuery.refetch();
                        }
                      }}
                    />
                  </View>
                ) : (
                  <View style={{ gap: 10 }}>
                    <CheckboxRow
                      label={t('meetings.settings.weekly.enableLabel')}
                      checked={weeklyState.enabled}
                      disabled={weeklyControlsDisabled}
                      onToggle={() =>
                        void handleSaveWeekly({
                          enabled: !weeklyState.enabled,
                        })
                      }
                    />

                    {weeklyState.enabled ? (
                      <View style={{ gap: 10 }}>
                        <Body tone="muted">{t('meetings.settings.weekly.mondayFixed')}</Body>

                        <View style={styles.row}>
                          <Text style={[styles.cardTitle, { color: palette.text }]}>
                            {t('meetings.settings.timeSelected', {
                              time: formatMinuteOfDay(weeklyState.minute),
                            })}
                          </Text>
                          <View style={styles.actionsRow}>
                            <SecondaryButton
                              label={t('meetings.settings.timeMinus15')}
                              accessibilityLabel={t('meetings.settings.timeMinus15A11y')}
                              disabled={
                                weeklyControlsDisabled ||
                                weeklyState.minute <= DIGEST_MINUTE_MIN
                              }
                              onPress={() =>
                                void handleSaveWeekly({
                                  enabled: true,
                                  minute: stepDigestMinute(
                                    weeklyState.minute,
                                    -DIGEST_MINUTE_STEP,
                                  ),
                                })
                              }
                            />
                            <SecondaryButton
                              label={t('meetings.settings.timePlus15')}
                              accessibilityLabel={t('meetings.settings.timePlus15A11y')}
                              disabled={
                                weeklyControlsDisabled ||
                                weeklyState.minute >= DIGEST_MINUTE_MAX
                              }
                              onPress={() =>
                                void handleSaveWeekly({
                                  enabled: true,
                                  minute: stepDigestMinute(
                                    weeklyState.minute,
                                    DIGEST_MINUTE_STEP,
                                  ),
                                })
                              }
                            />
                          </View>
                        </View>

                        <View
                          accessibilityLabel={t('meetings.settings.presetsLabel')}
                          style={styles.actionsRow}
                        >
                          {DIGEST_TIME_PRESETS.map((preset) => (
                            <ChoiceChip
                              key={`weekly-${preset}`}
                              label={formatMinuteOfDay(preset)}
                              selected={weeklyState.minute === preset}
                              disabled={weeklyControlsDisabled}
                              onPress={() =>
                                void handleSaveWeekly({ enabled: true, minute: preset })
                              }
                            />
                          ))}
                        </View>

                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.settings.timezoneReadout', {
                            zone: weeklyState.timeZone || deviceTimeZone,
                          })}
                        </Text>

                        <Text style={[styles.meta, { color: palette.muted }]}>
                          {t('meetings.settings.weekly.zeroAiNote')}
                        </Text>
                      </View>
                    ) : null}

                    {weeklyFeedback ? (
                      <View style={{ gap: 8 }}>
                        <Banner tone={weeklyFeedback.tone}>
                          <Body tone={weeklyFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                            {weeklyFeedback.text}
                          </Body>
                        </Banner>
                        {weeklyTzRetry ? (
                          <SecondaryButton
                            label={t('meetings.settings.retryVietnamTimezone')}
                            disabled={weeklyControlsDisabled}
                            onPress={() =>
                              void handleSaveWeekly(weeklyTzRetry, DEFAULT_NOTICE_TIME_ZONE)
                            }
                          />
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                )}
              </View>
            </View>
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}
