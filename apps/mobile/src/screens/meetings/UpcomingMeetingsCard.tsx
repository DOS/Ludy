// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Upcoming Calendar Meetings card: displays upcoming calendar events from meetings.agenda.list
// with one-tap record prefill and recorded meeting detail navigation (issue #9527, #10543, Refs #4889).

import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Badge, Body, PrimaryButton, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { preBriefText } from './i18n-pre-brief-followup.ts';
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
  scopeKey?: string;
  pendingAgendaIds?: ReadonlySet<string>;
  nowMs?: number;
  onOpenMeeting: (meetingId: string) => void | Promise<unknown>;
  onRecordEvent: (event: UpcomingAgendaEvent) => void | Promise<unknown>;
  onOpenBrief?: (event: UpcomingAgendaEvent) => void | Promise<unknown>;
}

function isUpcomingWhitespaceControl(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x85 ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function isUpcomingStrippedControlOrBidi(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x061c ||
    code === 0x200b ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Normalizes pending agenda event UUIDs into a trimmed lowercase set for case-insensitive matching.
 */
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

/**
 * Normalizes a recorded meeting ID, trimming whitespace and returning null when blank.
 */
export function normalizeUpcomingMeetingId(
  meetingId: string | null | undefined,
): string | null {
  if (typeof meetingId !== 'string') return null;
  const trimmed = meetingId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Deduplicates upcoming calendar events by trimmed lowercase `event.id`, dropping malformed
 * items with blank IDs and normalizing whitespace-only `meetingId` values to `null`.
 */
export function deduplicateUpcomingEvents(
  events: readonly UpcomingAgendaEvent[] | null | undefined,
): UpcomingAgendaEvent[] {
  if (!Array.isArray(events) || events.length === 0) return [];
  const seen = new Set<string>();
  const result: UpcomingAgendaEvent[] = [];
  for (const event of events) {
    if (!event || typeof event !== 'object' || typeof event.id !== 'string') continue;
    const trimmedId = event.id.trim();
    if (trimmedId.length === 0) continue;
    const key = trimmedId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const normalizedMeetingId = normalizeUpcomingMeetingId(event.meetingId);
    if (event.id === trimmedId && event.meetingId === normalizedMeetingId) {
      result.push(event);
    } else {
      result.push({
        ...event,
        id: trimmedId,
        meetingId: normalizedMeetingId,
      });
    }
  }
  return result;
}

/**
 * Returns `nowMs` only when it is a finite number, preventing `NaN`/`Infinity` from corrupting
 * active-event filtering.
 */
export function normalizeFiniteNowMs(nowMs: number | undefined): number | undefined {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : undefined;
}

/**
 * Returns a safe non-negative integer invitee count, rejecting `NaN`, `Infinity`, and negatives
 * and flooring positive fractional values.
 */
export function normalizeUpcomingInviteeCount(invitees: unknown): number {
  if (typeof invitees !== 'number' || !Number.isFinite(invitees) || invitees <= 0) {
    return 0;
  }
  return Math.floor(invitees);
}

/**
 * Repairs lone UTF-16 surrogates, strips C0/C1 control characters and Unicode bidi
 * override/isolate controls, and collapses whitespace into a safe single-line display title.
 */
export function sanitizeUpcomingMeetingTitle(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += raw.slice(i, i + 2);
          i += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    if (isUpcomingWhitespaceControl(code)) {
      out += ' ';
      continue;
    }
    if (isUpcomingStrippedControlOrBidi(code)) {
      continue;
    }
    out += raw.charAt(i);
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Resolves a sanitized display title for an upcoming event, falling back when empty.
 */
export function resolveUpcomingMeetingTitle(
  raw: string | null | undefined,
  fallbackTitle: string,
): string {
  const cleaned = sanitizeUpcomingMeetingTitle(raw);
  return cleaned.length > 0 ? cleaned : fallbackTitle;
}

export function UpcomingMeetingsCard(props: UpcomingMeetingsCardProps) {
  const {
    events,
    more = false,
    role,
    locale,
    isRecordingActive,
    scopeKey,
    pendingAgendaIds,
    nowMs,
    onOpenMeeting,
    onRecordEvent,
    onOpenBrief,
  } = props;
  const palette = usePalette();
  const [expandedState, setExpandedState] = useState<{
    scopeKey: string | undefined;
    expanded: boolean;
  }>(() => ({ scopeKey, expanded: false }));
  const [openTapLocked, setOpenTapLocked] = useState(false);

  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const openTapLockedRef = useRef(false);
  const recordTapLockedRef = useRef(false);
  const briefTapLockedRef = useRef(false);

  const normalizedPendingAgendaIds = useMemo(
    () => normalizePendingAgendaIds(pendingAgendaIds),
    [pendingAgendaIds],
  );
  const normalizedEvents = useMemo(() => deduplicateUpcomingEvents(events), [events]);
  const liveRecordedEventIds = useMemo(() => {
    const ids = new Set<string>();
    for (const event of normalizedEvents) {
      if (event.meetingId) {
        ids.add(event.id.trim().toLowerCase());
      }
    }
    return ids;
  }, [normalizedEvents]);
  const safeNowMs = normalizeFiniteNowMs(nowMs);
  const expanded = expandedState.scopeKey === scopeKey && expandedState.expanded;

  const liveGuardsRef = useRef({
    role,
    isRecordingActive,
    normalizedPendingAgendaIds,
    liveRecordedEventIds,
  });
  liveGuardsRef.current = {
    role,
    isRecordingActive,
    normalizedPendingAgendaIds,
    liveRecordedEventIds,
  };

  const cardState = resolveUpcomingMeetingsCardState({
    events: normalizedEvents,
    more,
    role,
    isRecordingActive,
    expanded,
    pendingAgendaIds: normalizedPendingAgendaIds,
    ...(safeNowMs !== undefined ? { nowMs: safeNowMs } : {}),
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      openTapLockedRef.current = false;
      recordTapLockedRef.current = false;
      briefTapLockedRef.current = false;
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    openTapLockedRef.current = false;
    recordTapLockedRef.current = false;
    briefTapLockedRef.current = false;
    setOpenTapLocked((prev) => (prev ? false : prev));
    setExpandedState((prev) =>
      prev.scopeKey === scopeKey && !prev.expanded ? prev : { scopeKey, expanded: false },
    );
  }, [scopeKey]);

  useEffect(() => {
    if (!cardState.hasMorePreview || normalizedEvents.length === 0) {
      setExpandedState((prev) =>
        prev.expanded ? { scopeKey: prev.scopeKey, expanded: false } : prev,
      );
    }
  }, [cardState.hasMorePreview, normalizedEvents.length]);

  if (cardState.visibleEvents.length === 0) {
    return null;
  }

  function handleOpenMeeting(rawMeetingId: string | null | undefined): void {
    const recordedMeetingId = normalizeUpcomingMeetingId(rawMeetingId);
    if (!recordedMeetingId || openTapLockedRef.current) {
      return;
    }
    const epoch = epochRef.current;
    openTapLockedRef.current = true;
    const release = () => {
      if (epochRef.current === epoch) {
        openTapLockedRef.current = false;
        if (mountedRef.current) {
          setOpenTapLocked(false);
        }
      }
    };
    let handedOffToPromise = false;
    let threw = false;
    try {
      const result = onOpenMeeting(recordedMeetingId);
      if (isPromiseLike(result)) {
        handedOffToPromise = true;
        if (mountedRef.current) {
          setOpenTapLocked(true);
        }
        void Promise.resolve(result).then(release, release);
      }
    } catch (err) {
      threw = true;
      release();
      throw err;
    } finally {
      if (!handedOffToPromise && !threw) {
        queueMicrotask(release);
      }
    }
  }

  function handleRecordEvent(
    event: UpcomingAgendaEvent,
    rowPendingUpload: boolean,
    rowRecordedMeetingId: string | null,
  ): void {
    const live = liveGuardsRef.current;
    const normalizedEventId = typeof event.id === 'string' ? event.id.trim().toLowerCase() : '';
    const liveRecordedMeetingId =
      rowRecordedMeetingId ??
      normalizeUpcomingMeetingId(event.meetingId) ??
      (normalizedEventId !== '' && live.liveRecordedEventIds.has(normalizedEventId)
        ? normalizedEventId
        : null);
    const livePendingUpload =
      rowPendingUpload ||
      (normalizedEventId !== '' && live.normalizedPendingAgendaIds.has(normalizedEventId));
    if (
      !(
        live.role !== 'viewer' &&
        !live.isRecordingActive &&
        !livePendingUpload &&
        !liveRecordedMeetingId
      ) ||
      recordTapLockedRef.current
    ) {
      return;
    }
    const epoch = epochRef.current;
    recordTapLockedRef.current = true;
    const release = () => {
      if (epochRef.current === epoch) {
        recordTapLockedRef.current = false;
      }
    };
    let handedOffToPromise = false;
    let threw = false;
    try {
      const result = onRecordEvent(event);
      if (isPromiseLike(result)) {
        handedOffToPromise = true;
        void Promise.resolve(result).then(release, release);
      }
    } catch (err) {
      threw = true;
      release();
      throw err;
    } finally {
      if (!handedOffToPromise && !threw) {
        queueMicrotask(release);
      }
    }
  }

  function handleOpenBrief(event: UpcomingAgendaEvent): void {
    if (!onOpenBrief || briefTapLockedRef.current) {
      return;
    }
    const epoch = epochRef.current;
    briefTapLockedRef.current = true;
    const release = () => {
      if (epochRef.current === epoch) {
        briefTapLockedRef.current = false;
      }
    };
    let handedOffToPromise = false;
    let threw = false;
    try {
      const result = onOpenBrief(event);
      if (isPromiseLike(result)) {
        handedOffToPromise = true;
        void Promise.resolve(result).then(release, release);
      }
    } catch (err) {
      threw = true;
      release();
      throw err;
    } finally {
      if (!handedOffToPromise && !threw) {
        queueMicrotask(release);
      }
    }
  }

  const {
    visibleEvents,
    hasMorePreview,
    hiddenCount,
    countLabel,
    showRecordingActiveHint,
  } = cardState;
  const untitledFallback = t('meetings.upcoming.untitled');
  const openDisabled = openTapLocked;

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
          const eventKey = event.id.trim().toLowerCase();
          const displayTitle = resolveUpcomingMeetingTitle(event.title, untitledFallback);
          const timeLabel = formatUpcomingEventTimeWindow(event.startsAt, event.endsAt, locale);
          const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
          const inviteeCount = normalizeUpcomingInviteeCount(event.invitees);
          const recordedMeetingId = normalizeUpcomingMeetingId(event.meetingId);
          const isPendingUpload =
            !recordedMeetingId && normalizedPendingAgendaIds.has(eventKey);
          const showRecordCta = role !== 'viewer' && !recordedMeetingId && !isPendingUpload;

          return (
            <View
              key={eventKey}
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

              {platformLabel || inviteeCount > 0 || isPendingUpload ? (
                <View style={styles.actionsRow}>
                  {platformLabel ? <Badge label={platformLabel} tone="info" /> : null}
                  {inviteeCount > 0 ? (
                    <Badge
                      label={t('meetings.upcoming.invitees', { count: String(inviteeCount) })}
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
                  accessibilityState={{ disabled: openDisabled }}
                  disabled={openDisabled}
                  onPress={() => handleOpenMeeting(recordedMeetingId)}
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
                    opacity: openDisabled ? 0.55 : 1,
                  }}
                >
                  <Text style={{ fontSize: 14, fontWeight: '600', color: palette.success }}>
                    {t('meetings.upcoming.recordedOpenLabel')}
                  </Text>
                </Pressable>
              ) : showRecordCta || onOpenBrief ? (
                <View style={styles.actionsRow}>
                  {showRecordCta ? (
                    <PrimaryButton
                      label={t('meetings.upcoming.recordButton')}
                      accessibilityLabel={t('meetings.upcoming.recordA11y', { title: displayTitle })}
                      accessibilityHint={
                        isRecordingActive ? t('meetings.upcoming.recordingActiveHint') : undefined
                      }
                      disabled={isRecordingActive}
                      onPress={() => handleRecordEvent(event, isPendingUpload, recordedMeetingId)}
                    />
                  ) : null}
                  {onOpenBrief ? (
                    <Pressable
                      testID={`upcoming-brief-btn-${eventKey}`}
                      accessibilityRole="button"
                      accessibilityLabel={preBriefText(locale, 'preBriefTriggerA11y', {
                        title: displayTitle,
                      })}
                      onPress={() => handleOpenBrief(event)}
                      style={{
                        minHeight: 48,
                        minWidth: 48,
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: palette.border,
                        backgroundColor: palette.surface,
                        paddingHorizontal: 14,
                        alignItems: 'center',
                        justifyContent: 'center',
                      }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: '600', color: palette.text }}>
                        {preBriefText(locale, 'preBriefTrigger')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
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
          onPress={() =>
            setExpandedState((prev) => ({
              scopeKey,
              expanded: !(prev.scopeKey === scopeKey && prev.expanded),
            }))
          }
        />
      ) : null}
    </View>
  );
}
