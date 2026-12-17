// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Upcoming Calendar Meetings card: displays upcoming calendar events from meetings.agenda.list
// with one-tap record prefill and recorded meeting detail navigation (issue #9527, Refs #4889).

import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Badge, Body, PrimaryButton, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  agendaJoinUrlPlatformLabel,
  formatUpcomingEventTimeWindow,
  resolveUpcomingMeetingsCardState,
  type UpcomingAgendaEvent,
} from './model.ts';

export interface UpcomingMeetingsCardProps {
  events: readonly UpcomingAgendaEvent[];
  more?: boolean;
  role: OrgRole;
  locale: Locale;
  isRecordingActive: boolean;
  pendingAgendaIds?: ReadonlySet<string>;
  nowMs?: number;
  onOpenMeeting: (meetingId: string) => void;
  onRecordEvent: (event: UpcomingAgendaEvent) => void;
}

export function UpcomingMeetingsCard(props: UpcomingMeetingsCardProps) {
  const {
    events,
    more = false,
    role,
    locale,
    isRecordingActive,
    pendingAgendaIds,
    nowMs,
    onOpenMeeting,
    onRecordEvent,
  } = props;
  const palette = usePalette();
  const [expanded, setExpanded] = useState(false);

  const cardState = resolveUpcomingMeetingsCardState({
    events,
    more,
    role,
    isRecordingActive,
    expanded,
    pendingAgendaIds,
    ...(nowMs !== undefined ? { nowMs } : {}),
  });

  if (cardState.visibleEvents.length === 0) {
    return null;
  }

  const {
    visibleEvents,
    hasMorePreview,
    hiddenCount,
    countLabel,
    showRecordingActiveHint,
  } = cardState;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.upcoming.heading')}</SectionHeading>
        <Badge label={t('meetings.upcoming.count', { count: countLabel })} tone="info" />
      </View>

      {showRecordingActiveHint ? (
        <Body tone="muted">{t('meetings.upcoming.recordingActiveHint')}</Body>
      ) : null}

      <View style={{ gap: 10 }}>
        {visibleEvents.map((event) => {
          const displayTitle = event.title || t('meetings.upcoming.untitled');
          const timeLabel = formatUpcomingEventTimeWindow(event.startsAt, event.endsAt, locale);
          const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
          const recordedMeetingId = event.meetingId;
          const isPendingUpload =
            !recordedMeetingId && Boolean(pendingAgendaIds?.has(event.id.toLowerCase()));
          const showRecordCta = role !== 'viewer' && !recordedMeetingId && !isPendingUpload;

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

              {recordedMeetingId ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('meetings.upcoming.openMeetingA11y', { title: displayTitle })}
                  onPress={() => onOpenMeeting(recordedMeetingId)}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    alignSelf: 'flex-start',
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
                  accessibilityLabel={t('meetings.upcoming.recordA11y', { title: displayTitle })}
                  accessibilityHint={
                    isRecordingActive ? t('meetings.upcoming.recordingActiveHint') : undefined
                  }
                  disabled={isRecordingActive}
                  onPress={() => onRecordEvent(event)}
                />
              ) : null}
            </View>
          );
        })}
      </View>

      {hasMorePreview ? (
        <SecondaryButton
          label={
            expanded
              ? t('meetings.upcoming.showLess')
              : t('meetings.upcoming.showMore', { count: String(hiddenCount) })
          }
          expanded={expanded}
          onPress={() => setExpanded((prev) => !prev)}
        />
      ) : null}
    </View>
  );
}
