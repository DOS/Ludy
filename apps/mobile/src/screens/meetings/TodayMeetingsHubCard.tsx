// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Today Meetings Hub card: displays today's scheduled calendar meetings, total overlap-merged duration,
// safe https join links, 1-tap Record/Open actions, expandable deterministic pre-meeting brief facts,
// truncation notices, and disabled-calendar prompt (issue #9769, #10515, Refs #4889).

import { useEffect, useMemo, useRef, useState } from 'react';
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
  type MeetingBriefLine,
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
  sessionScopeKey?: string;
  pendingAgendaIds?: ReadonlySet<string>;
  onOpenMeeting: (meetingId: string) => void;
  onRecordEvent: (event: UpcomingAgendaEvent) => void;
  onOpenPersonalSettings: () => void;
  onRetry: () => void;
}

/** Returns true when a Today Hub query error represents access/module revocation that must fail closed. */
export function isTodayHubRevocationError(
  errorReason: MeetingActionFailureReason | null,
): boolean {
  return (
    errorReason === 'auth' ||
    errorReason === 'module-disabled' ||
    errorReason === 'viewer'
  );
}

/** Returns true when the Today Hub must immediately hide all content (including stale cached data). */
export function shouldFailClosedTodayHub(input: {
  role: OrgRole;
  isOffline: boolean;
  isError: boolean;
  errorReason: MeetingActionFailureReason | null;
}): boolean {
  if (input.role === 'viewer' || input.isOffline) return true;
  if (input.isError && isTodayHubRevocationError(input.errorReason)) return true;
  return false;
}

/** Normalizes pending agenda event UUIDs into a trimmed lowercase set for case-insensitive matching. */
export function normalizePendingAgendaIds(
  pendingAgendaIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  const normalized = new Set<string>();
  if (!pendingAgendaIds) return normalized;
  for (const rawId of pendingAgendaIds) {
    if (typeof rawId !== 'string') continue;
    const trimmed = rawId.trim().toLowerCase();
    if (trimmed !== '') {
      normalized.add(trimmed);
    }
  }
  return normalized;
}

/** Trims a meeting title and falls back when empty or whitespace-only. */
export function resolveMeetingDisplayTitle(
  rawTitle: string | null | undefined,
  fallbackTitle: string,
): string {
  if (typeof rawTitle !== 'string') return fallbackTitle;
  const trimmed = rawTitle.trim();
  return trimmed.length > 0 ? trimmed : fallbackTitle;
}

/** Normalizes a meeting identifier, returning null when missing or whitespace-only. */
export function normalizeMeetingId(
  meetingId: string | null | undefined,
): string | null {
  if (typeof meetingId !== 'string') return null;
  const trimmed = meetingId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Returns a safe non-negative integer for numeric counters, guarding against NaN/Infinity/negatives. */
export function toSafeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

/** Returns a safe finite positive integer or null for optional count notices. */
export function toSafePositiveIntOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const floored = Math.floor(value);
  return floored > 0 ? floored : null;
}

/** Returns true when a deal money amount is a non-blank string safe for display formatting. */
export function hasNonBlankMoneyAmount(amount: unknown): amount is string {
  return typeof amount === 'string' && amount.trim() !== '';
}

/** Prunes expanded brief IDs so removed event IDs do not accumulate across schedule updates. */
export function pruneExpandedBriefIds(
  expanded: ReadonlySet<string>,
  items: readonly MeetingsTodayItem[] | null | undefined,
): ReadonlySet<string> {
  if (expanded.size === 0) return expanded;
  if (!items || items.length === 0) return new Set();
  const activeIds = new Set<string>();
  for (const item of items) {
    activeIds.add(item.event.id);
  }
  let changed = false;
  const next = new Set<string>();
  for (const id of expanded) {
    if (activeIds.has(id)) {
      next.add(id);
    } else {
      changed = true;
    }
  }
  return changed ? next : expanded;
}

/** Builds a per-meeting accessible label for the pre-meeting brief toggle button. */
export function formatBriefToggleA11yLabel(
  toggleLabel: string,
  displayTitle: string,
): string {
  return `${toggleLabel}: ${displayTitle}`;
}

function TodayBriefFactsPanel(props: {
  item: MeetingsTodayItem;
  briefLines: readonly MeetingBriefLine[];
  locale: Locale;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const { item, briefLines, locale, onOpenMeeting } = props;
  const palette = usePalette();
  const { brief } = item;
  const extraLines = briefLines.filter(
    (line) => line.kind !== 'decision' && line.kind !== 'item' && line.kind !== 'deal',
  );
  const previousMeetingId = normalizeMeetingId(brief.previous?.meetingId);
  const customerName =
    typeof brief.customer?.name === 'string' ? brief.customer.name.trim() : '';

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
              title: resolveMeetingDisplayTitle(
                brief.previous.title,
                t('meetings.upcoming.untitled'),
              ),
            })}
          </Text>
          {previousMeetingId ? (
            <LinkButton
              label={t('meetings.today.openPrevious')}
              onPress={() => onOpenMeeting(previousMeetingId)}
            />
          ) : null}
        </View>
      ) : null}

      {brief.decisions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {t('meetings.detail.brief.decisions')}
          </Text>
          {brief.decisions.map((decision, idx) => (
            <Body key={`dec-${idx}`}>{`- ${decision}`}</Body>
          ))}
        </View>
      ) : null}

      {brief.items.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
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
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {customerName !== ''
              ? t('meetings.detail.brief.deals', { name: customerName })
              : t('meetings.detail.brief.dealsNoName')}
          </Text>
          {brief.deals.map((deal) => {
            const detailParts: string[] = [];
            const dealStage = typeof deal.stage === 'string' ? deal.stage.trim() : '';
            if (dealStage !== '') detailParts.push(dealStage);
            if (hasNonBlankMoneyAmount(deal.amount)) {
              detailParts.push(formatBriefMoneyDisplay(deal.amount, 'VND'));
            }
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
    sessionScopeKey,
    pendingAgendaIds,
    onOpenMeeting,
    onRecordEvent,
    onOpenPersonalSettings,
    onRetry,
  } = props;
  const palette = usePalette();
  const [expandedBriefIds, setExpandedBriefIds] = useState<ReadonlySet<string>>(() => new Set());
  const [joinFeedback, setJoinFeedback] = useState<string | null>(null);
  const [joiningEventId, setJoiningEventId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const joinSeqRef = useRef(0);
  const joiningEventIdRef = useRef<string | null>(null);
  const recordTapLockedRef = useRef(false);
  const retryTapLockedRef = useRef(false);

  const failClosed = shouldFailClosedTodayHub({
    role,
    isOffline,
    isError,
    errorReason,
  });
  const todayEnabled = today?.enabled ?? null;
  const todayItems = today?.items ?? null;

  const normalizedPendingAgendaIds = useMemo(
    () => normalizePendingAgendaIds(pendingAgendaIds),
    [pendingAgendaIds],
  );

  const liveGuardsRef = useRef({
    failClosed,
    isLoading,
    isRecordingActive,
    normalizedPendingAgendaIds,
  });
  liveGuardsRef.current = {
    failClosed,
    isLoading,
    isRecordingActive,
    normalizedPendingAgendaIds,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      joinSeqRef.current += 1;
      joiningEventIdRef.current = null;
      recordTapLockedRef.current = false;
      retryTapLockedRef.current = false;
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    joinSeqRef.current += 1;
    joiningEventIdRef.current = null;
    recordTapLockedRef.current = false;
    retryTapLockedRef.current = false;
    setExpandedBriefIds((prev) => (prev.size === 0 ? prev : new Set()));
    setJoinFeedback(null);
    setJoiningEventId(null);
  }, [sessionScopeKey, role, isOffline, todayEnabled, failClosed]);

  useEffect(() => {
    setExpandedBriefIds((prev) => pruneExpandedBriefIds(prev, todayItems));
  }, [todayItems]);

  if (failClosed) {
    return null;
  }

  function handleRetry(): void {
    if (liveGuardsRef.current.failClosed || liveGuardsRef.current.isLoading || retryTapLockedRef.current) {
      return;
    }
    const epoch = epochRef.current;
    retryTapLockedRef.current = true;
    try {
      onRetry();
    } finally {
      queueMicrotask(() => {
        if (epochRef.current === epoch) {
          retryTapLockedRef.current = false;
        }
      });
    }
  }

  function handleOpenMeeting(meetingId: string | null | undefined): void {
    if (liveGuardsRef.current.failClosed) return;
    const safeId = normalizeMeetingId(meetingId);
    if (!safeId) return;
    onOpenMeeting(safeId);
  }

  function handleRecordEvent(
    event: UpcomingAgendaEvent,
    isPendingUpload: boolean,
    recordedMeetingId: string | null,
  ): void {
    const liveEventId = event.id.trim().toLowerCase();
    const livePendingUpload =
      isPendingUpload ||
      (liveEventId !== '' && liveGuardsRef.current.normalizedPendingAgendaIds.has(liveEventId));
    if (
      liveGuardsRef.current.failClosed ||
      liveGuardsRef.current.isRecordingActive ||
      livePendingUpload ||
      Boolean(recordedMeetingId) ||
      recordTapLockedRef.current
    ) {
      return;
    }
    const epoch = epochRef.current;
    recordTapLockedRef.current = true;
    try {
      onRecordEvent(event);
    } finally {
      queueMicrotask(() => {
        if (epochRef.current === epoch) {
          recordTapLockedRef.current = false;
        }
      });
    }
  }

  function toggleBrief(eventId: string): void {
    if (liveGuardsRef.current.failClosed) return;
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

  async function handleJoinMeeting(
    eventId: string,
    rawJoinUrl: string | null,
  ): Promise<void> {
    if (liveGuardsRef.current.failClosed) return;
    if (joiningEventIdRef.current === eventId) return;
    const epoch = epochRef.current;
    const seq = joinSeqRef.current + 1;
    joinSeqRef.current = seq;
    setJoinFeedback(null);

    const safeUrl = safeAgendaJoinUrl(rawJoinUrl);
    if (!safeUrl) {
      joiningEventIdRef.current = null;
      setJoiningEventId(null);
      setJoinFeedback(t('meetings.today.joinError'));
      return;
    }

    joiningEventIdRef.current = eventId;
    setJoiningEventId(eventId);
    try {
      const ok = await externalBrowser.openWeb(safeUrl, new URL(safeUrl).origin);
      if (
        !ok &&
        mountedRef.current &&
        !liveGuardsRef.current.failClosed &&
        epochRef.current === epoch &&
        joinSeqRef.current === seq
      ) {
        setJoinFeedback(t('meetings.today.joinError'));
      }
    } catch {
      if (
        mountedRef.current &&
        !liveGuardsRef.current.failClosed &&
        epochRef.current === epoch &&
        joinSeqRef.current === seq
      ) {
        setJoinFeedback(t('meetings.today.joinError'));
      }
    } finally {
      if (epochRef.current === epoch && joinSeqRef.current === seq) {
        joiningEventIdRef.current = null;
        if (mountedRef.current) {
          setJoiningEventId(null);
        }
      }
    }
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
        <SecondaryButton
          label={t('meetings.today.retry')}
          disabled={isLoading}
          busy={isLoading}
          onPress={handleRetry}
        />
      </View>
    );
  }

  if (!today) {
    return null;
  }

  if (!today.enabled) {
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('meetings.today.heading')}</SectionHeading>
        {isError ? (
          <View style={{ gap: 8 }}>
            <Banner tone="danger">
              <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
            </Banner>
            <SecondaryButton
              label={t('meetings.today.retry')}
              disabled={isLoading}
              busy={isLoading}
              onPress={handleRetry}
            />
          </View>
        ) : null}
        <Body tone="muted">{t('meetings.today.disabledBody')}</Body>
        <SecondaryButton
          label={t('meetings.today.openSettingsButton')}
          onPress={onOpenPersonalSettings}
        />
      </View>
    );
  }

  const safeTotalMinutes = toSafeNonNegativeInt(today.totalMinutes);
  const durationLabel = formatTodayDuration(safeTotalMinutes, locale);
  const safeBriefsFor = toSafePositiveIntOrNull(today.briefsFor);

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

      {isError ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
          </Banner>
          <SecondaryButton
            label={t('meetings.today.retry')}
            disabled={isLoading}
            busy={isLoading}
            onPress={handleRetry}
          />
        </View>
      ) : null}

      {joinFeedback ? (
        <View accessibilityLiveRegion="polite">
          <Banner tone="danger">
            <Body tone="danger">{joinFeedback}</Body>
          </Banner>
        </View>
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
            const displayTitle = resolveMeetingDisplayTitle(
              event.title,
              t('meetings.upcoming.untitled'),
            );
            const timeLabel = formatTodayEventTimeRange(event.startsAt, event.endsAt);
            const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
            const safeUrl = safeAgendaJoinUrl(event.joinUrl);
            const recordedMeetingId = normalizeMeetingId(event.meetingId);
            const normalizedEventId = event.id.trim().toLowerCase();
            const isPendingUpload =
              !recordedMeetingId &&
              normalizedEventId !== '' &&
              normalizedPendingAgendaIds.has(normalizedEventId);
            const showRecordCta = !recordedMeetingId && !isPendingUpload;
            const safeInvitees = toSafeNonNegativeInt(event.invitees);
            const briefLines = !brief.empty ? buildMeetingBriefLines(brief) : [];
            const hasBrief = !brief.empty && briefLines.length > 0;
            const briefExpanded = hasBrief && expandedBriefIds.has(event.id);
            const briefToggleLabel = briefExpanded
              ? t('meetings.today.briefHide')
              : t('meetings.today.briefShow', { count: String(briefLines.length) });
            const isJoiningThisEvent = joiningEventId === event.id;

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

                {platformLabel || safeInvitees > 0 || isPendingUpload ? (
                  <View style={styles.actionsRow}>
                    {platformLabel ? <Badge label={platformLabel} tone="info" /> : null}
                    {safeInvitees > 0 ? (
                      <Badge
                        label={t('meetings.upcoming.invitees', { count: String(safeInvitees) })}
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
                      onPress={() => handleOpenMeeting(recordedMeetingId)}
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
                      onPress={() => handleRecordEvent(event, isPendingUpload, recordedMeetingId)}
                    />
                  ) : null}

                  {safeUrl ? (
                    <SecondaryButton
                      label={t('meetings.today.joinButton')}
                      accessibilityLabel={t('meetings.today.joinA11y', { title: displayTitle })}
                      disabled={isJoiningThisEvent}
                      busy={isJoiningThisEvent}
                      onPress={() => void handleJoinMeeting(event.id, event.joinUrl)}
                    />
                  ) : null}

                  {hasBrief ? (
                    <SecondaryButton
                      label={briefToggleLabel}
                      accessibilityLabel={formatBriefToggleA11yLabel(
                        briefToggleLabel,
                        displayTitle,
                      )}
                      expanded={briefExpanded}
                      onPress={() => toggleBrief(event.id)}
                    />
                  ) : null}
                </View>

                {briefExpanded ? (
                  <TodayBriefFactsPanel
                    item={item}
                    briefLines={briefLines}
                    locale={locale}
                    onOpenMeeting={handleOpenMeeting}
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

      {safeBriefsFor !== null ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.today.briefsFor', { count: String(safeBriefsFor) })}
        </Text>
      ) : null}

      <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.today.privateNote')}</Text>
    </View>
  );
}
