// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Today Meetings Hub card: displays today's scheduled calendar meetings, total overlap-merged duration,
// safe https join links, 1-tap Record/Open actions, expandable deterministic pre-meeting brief facts,
// truncation notices, and disabled-calendar prompt (issue #9769, Refs #4889).

import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { externalBrowser } from '../../platform/browser.ts';
import { t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  LinkButton,
  PrimaryButton,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import type { MeetingActionFailureReason } from './actions.ts';
import {
  agendaJoinUrlPlatformLabel,
  buildMeetingBriefLines,
  formatBriefMoneyDisplay,
  formatIsoDayForLocale,
  formatTodayDuration,
  formatTodayEventTimeRange,
  safeAgendaJoinUrl,
  safeMeetingErrorKey,
  type MeetingsTodayFacts,
  type MeetingsTodayItem,
  type UpcomingAgendaEvent,
} from './model.ts';

export interface TodayMeetingsHubCardProps {
  today: MeetingsTodayFacts | null;
  isLoading: boolean;
  isError: boolean;
  errorReason: MeetingActionFailureReason | null;
  isOffline: boolean;
  role: OrgRole;
  locale: Locale;
  isRecordingActive: boolean;
  pendingAgendaIds?: ReadonlySet<string>;
  onOpenMeeting: (meetingId: string) => void;
  onRecordEvent: (event: UpcomingAgendaEvent) => void;
  onOpenPersonalSettings: () => void;
  onRetry: () => void;
}

function TodayBriefFactsPanel(props: {
  item: MeetingsTodayItem;
  locale: Locale;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const { item, locale, onOpenMeeting } = props;
  const palette = usePalette();
  const { brief } = item;
  const lines = buildMeetingBriefLines(brief);
  const extraLines = lines.filter(
    (line) => line.kind !== 'decision' && line.kind !== 'item' && line.kind !== 'deal',
  );

  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: palette.border,
        paddingTop: 10,
        gap: 8,
      }}
    >
      {brief.previous ? (
        <View style={styles.row}>
          <Text style={[styles.meta, { color: palette.muted, flex: 1 }]}>
            {t('meetings.today.briefFromPrevious', {
              title: brief.previous.title || t('meetings.upcoming.untitled'),
            })}
          </Text>
          <LinkButton
            label={t('meetings.today.openPrevious')}
            onPress={() => onOpenMeeting(brief.previous!.meetingId)}
          />
        </View>
      ) : null}

      {brief.decisions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.decisions')}
          </Text>
          {brief.decisions.map((decision, idx) => (
            <Body key={`dec-${idx}`}>{`- ${decision}`}</Body>
          ))}
        </View>
      ) : null}

      {brief.items.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {t('meetings.detail.brief.items')}
          </Text>
          {brief.items.map((actionItem) => {
            const due = actionItem.due ?? actionItem.whenDate;
            const dueSuffix = due
              ? ` (${t('meetings.detail.brief.dueOn', { date: formatIsoDayForLocale(due, locale) })})`
              : '';
            return (
              <Body key={actionItem.id}>{`- ${actionItem.title}${dueSuffix}`}</Body>
            );
          })}
        </View>
      ) : null}

      {brief.deals.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
            {brief.customer
              ? t('meetings.detail.brief.deals', { name: brief.customer.name })
              : t('meetings.detail.brief.dealsNoName')}
          </Text>
          {brief.deals.map((deal) => {
            const detailParts: string[] = [];
            if (deal.stage !== '') detailParts.push(deal.stage);
            if (deal.amount !== null) detailParts.push(formatBriefMoneyDisplay(deal.amount, 'VND'));
            const suffix = detailParts.length > 0 ? ` (${detailParts.join(' · ')})` : '';
            return <Body key={deal.id}>{`- ${deal.title}${suffix}`}</Body>;
          })}
        </View>
      ) : null}

      {extraLines.length > 0 ? (
        <View style={{ gap: 4 }}>
          {extraLines.map((line) => (
            <Body key={`extra-${line.n}`}>{`- ${line.text}`}</Body>
          ))}
        </View>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('meetings.today.briefDeterministicNote')}
      </Text>
    </View>
  );
}

export function TodayMeetingsHubCard(props: TodayMeetingsHubCardProps) {
  const {
    today,
    isLoading,
    isError,
    errorReason,
    isOffline,
    role,
    locale,
    isRecordingActive,
    pendingAgendaIds,
    onOpenMeeting,
    onRecordEvent,
    onOpenPersonalSettings,
    onRetry,
  } = props;
  const palette = usePalette();
  const [expandedBriefIds, setExpandedBriefIds] = useState<ReadonlySet<string>>(() => new Set());
  const [joinFeedback, setJoinFeedback] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  if (role === 'viewer' || isOffline) {
    return null;
  }

  if (isLoading && !today) {
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.today.loading')} />
          <Body tone="muted">{t('meetings.today.loading')}</Body>
        </View>
      </View>
    );
  }

  if (isError && !today) {
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <View style={styles.row}>
          <SectionHeading>{t('meetings.today.heading')}</SectionHeading>
          <LinkButton label={t('meetings.today.settingsShort')} onPress={onOpenPersonalSettings} />
        </View>
        <Banner tone="danger">
          <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
        </Banner>
        <SecondaryButton label={t('meetings.today.retry')} onPress={onRetry} />
      </View>
    );
  }

  if (!today) {
    return null;
  }

  function toggleBrief(eventId: string) {
    setExpandedBriefIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventId)) {
        next.delete(eventId);
      } else {
        next.add(eventId);
      }
      return next;
    });
  }

  async function handleJoinMeeting(rawJoinUrl: string | null) {
    setJoinFeedback(null);
    const safeUrl = safeAgendaJoinUrl(rawJoinUrl);
    if (!safeUrl) {
      setJoinFeedback(t('meetings.today.joinError'));
      return;
    }
    try {
      const ok = await externalBrowser.openWeb(safeUrl, new URL(safeUrl).origin);
      if (!ok && mountedRef.current) {
        setJoinFeedback(t('meetings.today.joinError'));
      }
    } catch {
      if (mountedRef.current) {
        setJoinFeedback(t('meetings.today.joinError'));
      }
    }
  }

  if (!today.enabled) {
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('meetings.today.heading')}</SectionHeading>
        <Body tone="muted">{t('meetings.today.disabledBody')}</Body>
        <SecondaryButton
          label={t('meetings.today.openSettingsButton')}
          onPress={onOpenPersonalSettings}
        />
      </View>
    );
  }

  const durationLabel = formatTodayDuration(today.totalMinutes, locale);

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 4 }}>
          <SectionHeading>{t('meetings.today.heading')}</SectionHeading>
          {today.items.length > 0 ? (
            <View style={{ alignSelf: 'flex-start' }}>
              <Badge
                label={t('meetings.today.summaryBadge', {
                  count: String(today.items.length),
                  duration: durationLabel,
                })}
                tone="info"
              />
            </View>
          ) : null}
        </View>
        <LinkButton label={t('meetings.today.settingsShort')} onPress={onOpenPersonalSettings} />
      </View>

      {joinFeedback ? (
        <Banner tone="danger">
          <Body tone="danger">{joinFeedback}</Body>
        </Banner>
      ) : null}

      {isRecordingActive && today.items.length > 0 ? (
        <Body tone="muted">{t('meetings.upcoming.recordingActiveHint')}</Body>
      ) : null}

      {today.items.length === 0 ? (
        <Body tone="muted">{t('meetings.today.empty')}</Body>
      ) : (
        <View style={{ gap: 10 }}>
          {today.items.map((item) => {
            const { event, brief } = item;
            const displayTitle = event.title || t('meetings.upcoming.untitled');
            const timeLabel = formatTodayEventTimeRange(event.startsAt, event.endsAt);
            const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
            const safeUrl = safeAgendaJoinUrl(event.joinUrl);
            const recordedMeetingId = event.meetingId;
            const isPendingUpload =
              !recordedMeetingId && Boolean(pendingAgendaIds?.has(event.id.toLowerCase()));
            const showRecordCta = !recordedMeetingId && !isPendingUpload;
            const briefLines = !brief.empty ? buildMeetingBriefLines(brief) : [];
            const hasBrief = !brief.empty && briefLines.length > 0;
            const briefExpanded = hasBrief && expandedBriefIds.has(event.id);

            return (
              <View
                key={event.id}
                style={[
                  styles.card,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    padding: 12,
                  },
                ]}
              >
                <Text style={[styles.cardTitle, { color: palette.text }]}>{displayTitle}</Text>

                {timeLabel ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>{timeLabel}</Text>
                ) : null}

                {platformLabel || event.invitees > 0 || isPendingUpload ? (
                  <View style={styles.actionsRow}>
                    {platformLabel ? <Badge label={platformLabel} tone="info" /> : null}
                    {event.invitees > 0 ? (
                      <Badge
                        label={t('meetings.upcoming.invitees', { count: String(event.invitees) })}
                        tone="info"
                      />
                    ) : null}
                    {isPendingUpload ? (
                      <Badge label={t('meetings.upcoming.uploadingBadge')} tone="warn" />
                    ) : null}
                  </View>
                ) : null}

                <View style={styles.actionsRow}>
                  {recordedMeetingId ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.upcoming.openMeetingA11y', {
                        title: displayTitle,
                      })}
                      onPress={() => onOpenMeeting(recordedMeetingId)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.success,
                        backgroundColor: palette.surface,
                        paddingHorizontal: 14,
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: '600', color: palette.success }}>
                        {t('meetings.upcoming.recordedOpenLabel')}
                      </Text>
                    </Pressable>
                  ) : showRecordCta ? (
                    <PrimaryButton
                      label={t('meetings.upcoming.recordButton')}
                      accessibilityLabel={t('meetings.upcoming.recordA11y', {
                        title: displayTitle,
                      })}
                      accessibilityHint={
                        isRecordingActive ? t('meetings.upcoming.recordingActiveHint') : undefined
                      }
                      disabled={isRecordingActive}
                      onPress={() => onRecordEvent(event)}
                    />
                  ) : null}

                  {safeUrl ? (
                    <SecondaryButton
                      label={t('meetings.today.joinButton')}
                      accessibilityLabel={t('meetings.today.joinA11y', { title: displayTitle })}
                      onPress={() => void handleJoinMeeting(event.joinUrl)}
                    />
                  ) : null}

                  {hasBrief ? (
                    <SecondaryButton
                      label={
                        briefExpanded
                          ? t('meetings.today.briefHide')
                          : t('meetings.today.briefShow', { count: String(briefLines.length) })
                      }
                      expanded={briefExpanded}
                      onPress={() => toggleBrief(event.id)}
                    />
                  ) : null}
                </View>

                {briefExpanded ? (
                  <TodayBriefFactsPanel
                    item={item}
                    locale={locale}
                    onOpenMeeting={onOpenMeeting}
                  />
                ) : null}
              </View>
            );
          })}
        </View>
      )}

      {today.moreEvents ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.today.moreEvents', { count: String(today.items.length) })}
        </Text>
      ) : null}

      {today.briefsFor !== null ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.today.briefsFor', { count: String(today.briefsFor) })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.today.privateNote')}</Text>
    </View>
  );
}
