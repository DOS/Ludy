// SPDX-License-Identifier: AGPL-3.0-only
// Next Follow-up Meeting Calendar Block card (issue #9756, Refs #4889, Slice 3u):
// 100% deterministic (zero AI), backed by `meetings.next.status` (`refetchOnWindowFocus: false`)
// and `meetings.next.confirm`. Displays candidate days from published action items or up to 3 free
// calendar days, lets the recorder adjust day/time/duration/invite title and explicitly confirm
// adding one block to their own calendar (never auto-creates), and offers a 1-tap Copy/Share
// open-items agenda fallback when calendar is disconnected or offline.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, TextInput, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  confirmNextMeeting,
  loadNextMeetingStatus,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  canShowNextMeetingCard,
  extractPublishedOpenAgendaItems,
  formatIsoDayForLocale,
  formatNextMeetingClock,
  formatNextMeetingInviteText,
  formatNextMeetingOpenItemsFallbackText,
  NEXT_MEETING_LENGTH_PRESETS,
  NEXT_MEETING_TITLE_MAX,
  parseNextMeetingClockToMinute,
  resolveNextMeetingOptions,
  safeMeetingErrorKey,
  shiftNextMeetingMinute,
  type MeetingResults,
  type NextMeetingConfirmed,
  type NextMeetingStatus,
} from './model.ts';

interface NextMeetingCardProps {
  meetingId: string;
  meetingTitle: string;
  results: MeetingResults | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  isRecorder: boolean;
  locale: Locale;
  isReadOnly: boolean;
  resultsRestricted: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
};

function formatNextActionError(outcome: {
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

export function NextMeetingCard(props: NextMeetingCardProps) {
  const {
    meetingId,
    meetingTitle,
    results,
    serverUrl,
    orgSlug,
    userId,
    role,
    isRecorder,
    locale,
    isReadOnly,
    resultsRestricted,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [pickedDay, setPickedDay] = useState('');
  const [timeText, setTimeText] = useState('09:00');
  const [lengthMinutes, setLengthMinutes] = useState(60);
  const [inviteTitle, setInviteTitle] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [confirmedResult, setConfirmedResult] = useState<NextMeetingConfirmed | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const userEditedLengthRef = useRef(false);
  const userEditedTitleRef = useRef(false);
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
    userEditedLengthRef.current = false;
    userEditedTitleRef.current = false;
    setPickedDay('');
    setTimeText('09:00');
    setLengthMinutes(60);
    setInviteTitle('');
    setSubmitting(false);
    setConfirmedResult(null);
    setSubmitError(null);
    setShareFeedback(null);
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
        setSubmitting(false);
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

  const eligible = canShowNextMeetingCard({
    isRecorder,
    role,
    hasPublishedMinutes: Boolean(results?.published),
    resultsRestricted,
    accessRevoked,
  });

  const statusQueryKey = useMemo(
    () => ['meetings', 'next-status', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const statusQuery = useQuery<NextMeetingStatus, QueryReasonError>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadNextMeetingStatus(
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
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = statusQuery.error;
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
  }, [statusQuery.error]);

  const status = statusQuery.data ?? null;
  const resolved = useMemo(
    () => (status ? resolveNextMeetingOptions(status) : { suggested: false, options: [] }),
    [status],
  );

  useEffect(() => {
    if (!status) return;
    if (!userEditedLengthRef.current) {
      setLengthMinutes(status.lengthMinutes);
    }
    if (!userEditedTitleRef.current) {
      setInviteTitle(status.title || meetingTitle);
    }
    const first = resolved.options[0];
    if (!first) {
      if (pickedDay !== '') setPickedDay('');
      return;
    }
    if (!resolved.options.some((o) => o.day === pickedDay)) {
      setPickedDay(first.day);
      setTimeText(formatNextMeetingClock(first.startMinute ?? status.startMinute));
    }
  }, [status, resolved.options, pickedDay, meetingTitle]);

  const fallbackAgenda = useMemo(() => extractPublishedOpenAgendaItems(results), [results]);

  if (!eligible) {
    return null;
  }

  const errorReason = statusQuery.isError ? (statusQuery.error.reason ?? null) : null;
  if (errorReason === 'module-disabled' || errorReason === 'auth' || errorReason === 'not-found') {
    return null;
  }

  const hasOptions = resolved.options.length > 0;
  const activeDay = resolved.options.some((o) => o.day === pickedDay)
    ? pickedDay
    : (resolved.options[0]?.day ?? '');
  const chosenOption = resolved.options.find((o) => o.day === activeDay) ?? null;
  const parsedMinute = parseNextMeetingClockToMinute(timeText);
  const lengthOptions = (NEXT_MEETING_LENGTH_PRESETS as readonly number[]).includes(lengthMinutes)
    ? [...NEXT_MEETING_LENGTH_PRESETS]
    : [...NEXT_MEETING_LENGTH_PRESETS, lengthMinutes].sort((a, b) => a - b);

  const effectiveTitle = (inviteTitle.trim() || status?.title || meetingTitle).trim();
  const effectiveAgenda =
    status && status.agenda.length > 0 ? status.agenda : fallbackAgenda;

  function markEdited() {
    setConfirmedResult(null);
    setSubmitError(null);
    setShareFeedback(null);
  }

  async function handleCopyText(text: string) {
    if (!text) return;
    const ok = await sharePort.copyText(text);
    if (!mountedRef.current || scopeRef.current !== currentScope) return;
    setShareFeedback(
      ok
        ? { tone: 'info', text: t('meetings.detail.next.copied') }
        : { tone: 'danger', text: t('meetings.detail.next.copyFailed') },
    );
  }

  async function handleShareText(text: string, title: string) {
    if (!text) return;
    const outcome = await sharePort.shareText({ title: title || undefined, message: text });
    if (!mountedRef.current || scopeRef.current !== currentScope) return;
    if (outcome === 'shared') {
      setShareFeedback({ tone: 'info', text: t('meetings.detail.next.shared') });
      return;
    }
    if (outcome === 'dismissed') {
      setShareFeedback(null);
      return;
    }
    await handleCopyText(text);
  }

  async function handleConfirmCalendarBlock() {
    if (
      !status ||
      isReadOnly ||
      actingRef.current ||
      parsedMinute === null ||
      activeDay === ''
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setShareFeedback(null);

    try {
      const outcome = await confirmNextMeeting(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          day: activeDay,
          startMinute: parsedMinute,
          lengthMinutes,
          confirmed: true,
          role,
          isRecorder,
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
        setSubmitError(formatNextActionError(outcome));
        if (
          outcome.reason === 'next-meeting-date-invalid' ||
          outcome.reason === 'next-meeting-slot-busy'
        ) {
          void statusQuery.refetch();
        }
        return;
      }

      setConfirmedResult(outcome.value);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['meetings', 'agenda', serverUrl, orgSlug] }),
        qc.invalidateQueries({ queryKey: ['meetings', 'prep', serverUrl, orgSlug] }),
      ]);
      void statusQuery.refetch();
    } finally {
      if (mountedRef.current && scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        setSubmitting(false);
      }
    }
  }

  // Loading state while fetching next-meeting status online.
  if (!isReadOnly && statusQuery.isPending) {
    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 8 },
        ]}
      >
        <SectionHeading>{t('meetings.detail.next.title')}</SectionHeading>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator color={palette.primary} />
          <Body tone="muted">{t('meetings.detail.next.refresh')}</Body>
        </View>
      </View>
    );
  }

  // Calendar disconnected / no proposed slots / offline / load error: show 1-tap open-items agenda fallback when open items exist.
  if (isReadOnly || statusQuery.isError || !status || !hasOptions) {
    if (effectiveAgenda.length === 0) {
      return null;
    }
    const fallbackText = formatNextMeetingOpenItemsFallbackText({
      title: effectiveTitle,
      agendaTitle: t('meetings.detail.next.agendaTitle'),
      agenda: effectiveAgenda,
    });
    const fallbackNote = isReadOnly
      ? t('meetings.detail.next.fallbackOfflineDesc')
      : statusQuery.isError
        ? t('meetings.detail.next.fallbackErrorDesc')
        : t('meetings.detail.next.fallbackDesc');

    return (
      <View
        style={[
          styles.card,
          { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
        ]}
      >
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <SectionHeading>{t('meetings.detail.next.fallbackTitle')}</SectionHeading>
          </View>
          {!isReadOnly ? (
            <SecondaryButton
              label={t('meetings.detail.next.refresh')}
              busy={statusQuery.isFetching && !statusQuery.isPending}
              disabled={statusQuery.isFetching}
              onPress={() => void statusQuery.refetch()}
            />
          ) : null}
        </View>

        <Body tone="muted">{fallbackNote}</Body>

        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.next.agendaTitle')}
          </Text>
          {effectiveAgenda.map((item, idx) => (
            <Body key={`fallback-agenda-${idx}`}>{`- ${item}`}</Body>
          ))}
        </View>

        <View style={styles.actionsRow}>
          <SecondaryButton
            label={t('meetings.detail.next.copyAgenda')}
            disabled={fallbackText === ''}
            onPress={() => void handleCopyText(fallbackText)}
          />
          <SecondaryButton
            label={t('meetings.detail.next.shareAgenda')}
            disabled={fallbackText === ''}
            onPress={() => void handleShareText(fallbackText, effectiveTitle)}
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
    );
  }

  const dayLabel = formatIsoDayForLocale(activeDay, locale);
  const blocked = parsedMinute === null || activeDay === '' || submitting;
  const inviteText =
    parsedMinute !== null
      ? formatNextMeetingInviteText({
          title: effectiveTitle,
          dayLabel,
          minute: parsedMinute,
          agendaTitle: t('meetings.detail.next.agendaTitle'),
          agenda: effectiveAgenda,
        })
      : '';

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <View style={{ flex: 1 }}>
          <SectionHeading>{t('meetings.detail.next.title')}</SectionHeading>
        </View>
        <SecondaryButton
          label={t('meetings.detail.next.refresh')}
          busy={statusQuery.isFetching && !statusQuery.isPending}
          disabled={statusQuery.isFetching || submitting}
          onPress={() => void statusQuery.refetch()}
        />
      </View>

      <Body tone="muted">
        {resolved.suggested
          ? t('meetings.detail.next.descSuggested')
          : t('meetings.detail.next.desc')}
      </Body>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.dayLabel')}
        </Text>
        <View style={styles.actionsRow}>
          {resolved.options.map((opt) => {
            const label = formatIsoDayForLocale(opt.day, locale);
            const chipLabel = resolved.suggested
              ? t('meetings.detail.next.suggestedDay', { day: label })
              : label;
            return (
              <ChoiceChip
                key={opt.day}
                label={chipLabel}
                selected={opt.day === activeDay}
                disabled={submitting}
                onPress={() => {
                  setPickedDay(opt.day);
                  if (opt.startMinute !== null) {
                    setTimeText(formatNextMeetingClock(opt.startMinute));
                  }
                  markEdited();
                }}
              />
            );
          })}
        </View>
      </View>

      {chosenOption?.itemTitle ? (
        <Body tone="muted">
          {t('meetings.detail.next.fromItem', { item: chosenOption.itemTitle })}
        </Body>
      ) : null}

      {resolved.suggested ? (
        <Body tone="muted">{t('meetings.detail.next.suggestedNote')}</Body>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.timeLabel')}
        </Text>
        <View style={styles.actionsRow}>
          <TextInput
            accessibilityLabel={t('meetings.detail.next.timeLabel')}
            value={timeText}
            editable={!submitting}
            maxLength={5}
            keyboardType="numbers-and-punctuation"
            placeholder="09:00"
            placeholderTextColor={palette.muted}
            onChangeText={(val) => {
              setTimeText(val);
              markEdited();
            }}
            style={[
              styles.input,
              {
                minWidth: 112,
                borderColor: parsedMinute === null ? palette.danger : palette.border,
                color: palette.text,
                backgroundColor: palette.background,
              },
            ]}
          />
          <SecondaryButton
            label={t('meetings.detail.next.timeMinus15')}
            accessibilityLabel={t('meetings.detail.next.timeMinus15A11y')}
            disabled={submitting}
            onPress={() => {
              const base = parsedMinute ?? chosenOption?.startMinute ?? status.startMinute;
              setTimeText(formatNextMeetingClock(shiftNextMeetingMinute(base, -15)));
              markEdited();
            }}
          />
          <SecondaryButton
            label={t('meetings.detail.next.timePlus15')}
            accessibilityLabel={t('meetings.detail.next.timePlus15A11y')}
            disabled={submitting}
            onPress={() => {
              const base = parsedMinute ?? chosenOption?.startMinute ?? status.startMinute;
              setTimeText(formatNextMeetingClock(shiftNextMeetingMinute(base, 15)));
              markEdited();
            }}
          />
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.lengthLabel')}
        </Text>
        <View style={styles.actionsRow}>
          {lengthOptions.map((mins) => (
            <ChoiceChip
              key={mins}
              label={t('meetings.detail.next.minutes', { n: String(mins) })}
              selected={lengthMinutes === mins}
              disabled={submitting}
              onPress={() => {
                userEditedLengthRef.current = true;
                setLengthMinutes(mins);
                markEdited();
              }}
            />
          ))}
        </View>
      </View>

      <View style={{ gap: 6 }}>
        <Body tone="muted">
          {t('meetings.detail.next.calendarTitle', { title: status.title })}
        </Body>
        <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
          {t('meetings.detail.next.inviteTitleLabel')}
        </Text>
        <TextInput
          accessibilityLabel={t('meetings.detail.next.inviteTitleLabel')}
          value={inviteTitle}
          editable={!submitting}
          maxLength={NEXT_MEETING_TITLE_MAX}
          placeholder={status.title || meetingTitle}
          placeholderTextColor={palette.muted}
          onChangeText={(val) => {
            userEditedTitleRef.current = true;
            setInviteTitle(val);
            setShareFeedback(null);
          }}
          style={[
            styles.input,
            {
              borderColor: palette.border,
              color: palette.text,
              backgroundColor: palette.background,
            },
          ]}
        />
      </View>

      {effectiveAgenda.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.next.agendaTitle')}
          </Text>
          {effectiveAgenda.map((item, idx) => (
            <Body key={`next-agenda-${idx}`}>{`- ${item}`}</Body>
          ))}
        </View>
      ) : (
        <Body tone="muted">{t('meetings.detail.next.agendaNone')}</Body>
      )}

      <Body tone="muted">{t('meetings.detail.next.effect')}</Body>

      {parsedMinute === null ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.next.needTime')}</Body>
        </Banner>
      ) : null}

      <View style={styles.actionsRow}>
        <PrimaryButton
          label={
            submitting
              ? t('meetings.detail.next.confirming')
              : t('meetings.detail.next.confirm')
          }
          busy={submitting}
          disabled={blocked}
          onPress={() => void handleConfirmCalendarBlock()}
        />
        <SecondaryButton
          label={t('meetings.detail.next.copyInvite')}
          disabled={inviteText === '' || submitting}
          onPress={() => void handleCopyText(inviteText)}
        />
        <SecondaryButton
          label={t('meetings.detail.next.shareInvite')}
          disabled={inviteText === '' || submitting}
          onPress={() => void handleShareText(inviteText, effectiveTitle)}
        />
      </View>

      {submitError ? (
        <Banner tone="danger">
          <Body tone="danger">{submitError}</Body>
        </Banner>
      ) : null}

      {confirmedResult ? (
        <Banner tone="info">
          <View style={{ gap: 4 }}>
            <View style={{ alignSelf: 'flex-start' }}>
              <Badge
                label={
                  confirmedResult.alreadyAdded
                    ? t('meetings.detail.next.alreadyAdded')
                    : t('meetings.detail.next.saved')
                }
                tone="success"
              />
            </View>
          </View>
        </Banner>
      ) : chosenOption?.added ? (
        <Body tone="muted">{t('meetings.detail.next.onCalendar')}</Body>
      ) : null}

      {shareFeedback ? (
        <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
          <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
            {shareFeedback.text}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}
