// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Pre-Meeting Prep card: upcoming series meetings within 30 minutes showing open points and prior published decisions with AI-off parity (issue #9217).

import { useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { LoadedAgendaPrep, MeetingActionFailureReason } from './actions.ts';
import { safeMeetingErrorKey } from './model.ts';

export interface PreMeetingPrepCardProps {
  prep: LoadedAgendaPrep | null;
  isLoading: boolean;
  isError: boolean;
  errorReason: MeetingActionFailureReason | null;
  isOffline: boolean;
  locale: Locale;
  onRetry: () => void;
  onOpenMeeting: (meetingId: string) => void;
}

export function PreMeetingPrepCard(props: PreMeetingPrepCardProps) {
  const { prep, isLoading, isError, errorReason, isOffline, locale, onRetry, onOpenMeeting } = props;
  const palette = usePalette();
  const [expandedByAgendaId, setExpandedByAgendaId] = useState<Record<string, boolean>>({});

  if (
    isError &&
    (errorReason === 'module-disabled' || errorReason === 'viewer' || errorReason === 'auth')
  ) {
    return null;
  }

  if (!isOffline && !isLoading && !isError && !prep) {
    return null;
  }

  function toggleCard(agendaId: string, fallbackExpanded: boolean) {
    setExpandedByAgendaId((prev) => {
      const current = Object.hasOwn(prev, agendaId) ? prev[agendaId] : fallbackExpanded;
      return { ...prev, [agendaId]: !current };
    });
  }

  const cardCount = prep?.enabled ? prep.cards.length : 0;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.prep.heading')}</SectionHeading>
        {cardCount > 0 ? (
          <Badge label={t('meetings.prep.count', { count: String(cardCount) })} tone="info" />
        ) : null}
      </View>

      {isOffline ? (
        <Body tone="muted">{t('meetings.prep.offline')}</Body>
      ) : isLoading ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.prep.loading')} />
          <Body tone="muted">{t('meetings.prep.loading')}</Body>
        </View>
      ) : isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                ? t(safeMeetingErrorKey(errorReason))
                : t('meetings.prep.error')}
            </Body>
          </Banner>
          <SecondaryButton label={t('meetings.prep.retry')} onPress={onRetry} />
        </View>
      ) : !prep?.enabled ? (
        <Body tone="muted">{t('meetings.prep.calendarDisabled')}</Body>
      ) : prep.cards.length === 0 ? (
        <View style={{ gap: 4 }}>
          <Body tone="muted">{t('meetings.prep.emptyTitle')}</Body>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.prep.emptyBody')}</Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {prep.cards.map((card, idx) => {
            const isExpanded = expandedByAgendaId[card.agendaId] ?? idx === 0;
            const cardTitle = card.upcomingTitle ?? card.previousMeetingTitle;
            const summaryLabel = t('meetings.prep.summaryCounts', {
              actions: String(card.openActions.length),
              decisions: String(card.decisions.length),
            });
            const startLabel = card.upcomingStartsAt
              ? formatDateTimeShort(card.upcomingStartsAt, locale)
              : null;

            return (
              <View
                key={card.agendaId}
                style={[
                  styles.card,
                  {
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    padding: 12,
                  },
                ]}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={t('meetings.prep.toggleExpandA11y', { title: cardTitle })}
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => toggleCard(card.agendaId, idx === 0)}
                  style={{ minHeight: 48, gap: 6, justifyContent: 'center' }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{cardTitle}</Text>
                    <Badge label={isExpanded ? '-' : '+'} tone="info" />
                  </View>

                  <View style={styles.actionsRow}>
                    <Badge label={summaryLabel} tone="info" />
                    {card.upcomingPlatform ? <Badge label={card.upcomingPlatform} tone="info" /> : null}
                  </View>

                  {startLabel ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>{startLabel}</Text>
                  ) : null}

                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.prep.fromPrevious', {
                      title: card.previousMeetingTitle,
                      date: formatDateShort(card.previousMeetingDate, locale),
                    })}
                  </Text>
                </Pressable>

                {isExpanded ? (
                  <View style={{ gap: 8, paddingTop: 4 }}>
                    {card.openActions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('meetings.prep.openPointsHeading')}
                        </Text>
                        {card.openActions.map((action, actionIdx) => (
                          <Body key={`${card.agendaId}-act-${actionIdx}`}>
                            {action.dueDate
                              ? `- ${action.title} (${t('meetings.prep.due', { date: formatDateShort(action.dueDate, locale) })})`
                              : `- ${action.title}`}
                          </Body>
                        ))}
                      </View>
                    ) : null}

                    {card.decisions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('meetings.prep.decisionsHeading')}
                        </Text>
                        {card.decisions.map((decision, decisionIdx) => (
                          <Body key={`${card.agendaId}-dec-${decisionIdx}`}>{`- ${decision}`}</Body>
                        ))}
                      </View>
                    ) : null}

                    <SecondaryButton
                      label={t('meetings.prep.viewPreviousMeeting')}
                      onPress={() => onOpenMeeting(card.previousMeetingId)}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
