// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Pre-Meeting Prep card: upcoming series meetings within 30 minutes showing open points and prior published decisions with AI-off parity (issue #9217, #10533).

import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { t } from '../../runtime.ts';
import { Badge, Banner, Body, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, formatDateTimeShort, type Locale } from '../approvals/format.ts';
import type { LoadedAgendaPrep, MeetingActionFailureReason } from './actions.ts';
import {
  AGENDA_PREP_ACTIONS_MAX,
  AGENDA_PREP_DECISIONS_MAX,
  AGENDA_PREP_MAX_ITEMS,
  safeMeetingErrorKey,
  type UpcomingPrepCard,
} from './model.ts';

export const PREP_TAP_LOCK_MS = 400;
export const MAX_PREP_CARDS = AGENDA_PREP_MAX_ITEMS;
export const MAX_PREP_ACTIONS_PER_CARD = AGENDA_PREP_ACTIONS_MAX;
export const MAX_PREP_DECISIONS_PER_CARD = AGENDA_PREP_DECISIONS_MAX;

const PREP_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?$/;

export type PrepErrorMessageKey = ReturnType<typeof safeMeetingErrorKey> | 'meetings.prep.error';

export interface SanitizedPrepActionItem {
  title: string;
  dueDate: string | null;
}

export interface SanitizedPrepCard {
  agendaId: string;
  title: string;
  upcomingStartsAt: string | null;
  upcomingPlatform: string | null;
  previousMeetingId: string | null;
  previousMeetingTitle: string;
  previousMeetingDate: string | null;
  decisions: string[];
  openActions: SanitizedPrepActionItem[];
}

export interface PreMeetingPrepCardProps {
  prep: LoadedAgendaPrep | null;
  isLoading: boolean;
  isError: boolean;
  errorReason: MeetingActionFailureReason | null;
  isOffline: boolean;
  locale: Locale;
  sessionKey?: string;
  onRetry: () => void;
  onOpenMeeting: (meetingId: string) => void;
}

function isPrepWhitespaceSeparator(code: number): boolean {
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

function isPrepStrippedControlOrBidi(code: number): boolean {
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

/**
 * Strips C0/C1 control characters, Unicode bidi overrides/isolates, and line/paragraph separators,
 * then collapses whitespace for safe single-line mobile display.
 */
export function sanitizePrepText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (isPrepWhitespaceSeparator(code)) {
      out += ' ';
      continue;
    }
    if (isPrepStrippedControlOrBidi(code)) {
      continue;
    }
    out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Resolves a prep card display title by falling back from upcomingTitle -> previousMeetingTitle -> untitledFallback.
 */
export function resolvePrepCardTitle(
  upcomingTitle: string | null | undefined,
  previousMeetingTitle: string | null | undefined,
  untitledFallback: string,
): string {
  const cleanUpcoming = sanitizePrepText(upcomingTitle);
  if (cleanUpcoming.length > 0) return cleanUpcoming;
  const cleanPrevious = sanitizePrepText(previousMeetingTitle);
  if (cleanPrevious.length > 0) return cleanPrevious;
  return untitledFallback;
}

/**
 * Normalizes a non-empty identifier (agendaId or previousMeetingId), stripping control/bidi characters.
 */
export function normalizePrepId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (isPrepWhitespaceSeparator(code) || isPrepStrippedControlOrBidi(code)) {
      continue;
    }
    out += ch;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizePrepIsoDateTime(trimmed: string): string {
  const match = PREP_ISO_DATE_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return trimmed;
  if (match[4] === undefined || match[5] === undefined) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  const sec = match[6] !== undefined ? `:${match[6]}` : ':00';
  const frac = match[7] !== undefined ? `.${match[7].slice(0, 3).padEnd(3, '0')}` : '';
  let tz = '';
  if (trimmed.endsWith('Z')) {
    tz = 'Z';
  } else if (match[8] !== undefined && match[9] !== undefined) {
    const signIndex = trimmed.lastIndexOf('+') >= 10 ? trimmed.lastIndexOf('+') : trimmed.lastIndexOf('-');
    const sign = signIndex >= 10 ? trimmed[signIndex] : '+';
    tz = `${sign}${match[8]}:${match[9]}`;
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}${sec}${frac}${tz}`;
}

/**
 * Validates ISO YYYY-MM-DD or ISO-8601 date-time strings so invalid dates never render as "Invalid Date".
 */
export function isValidPrepDateString(value: string | null | undefined): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length === 0) return false;
  if (sanitizePrepText(trimmed) !== trimmed) return false;
  const match = PREP_ISO_DATE_RE.exec(trimmed);
  if (!match?.[1] || !match[2] || !match[3]) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const calendarProbe = new Date(Date.UTC(year, month - 1, day));
  if (
    Number.isNaN(calendarProbe.getTime()) ||
    calendarProbe.getUTCFullYear() !== year ||
    calendarProbe.getUTCMonth() !== month - 1 ||
    calendarProbe.getUTCDate() !== day
  ) {
    return false;
  }
  if (match[4] !== undefined && match[5] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (match[8] !== undefined && match[9] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMinute = Number(match[9]);
    if (tzHour > 23 || tzMinute > 59) return false;
  }
  if (trimmed.length === 10) return true;
  return Number.isFinite(new Date(normalizePrepIsoDateTime(trimmed)).getTime());
}

export function formatPrepDate(value: string | null | undefined, locale: Locale): string | null {
  if (!isValidPrepDateString(value)) return null;
  const formatted = formatDateShort(normalizePrepIsoDateTime(value.trim()), locale);
  return formatted.length > 0 ? formatted : null;
}

export function formatPrepDateTime(value: string | null | undefined, locale: Locale): string | null {
  if (!isValidPrepDateString(value)) return null;
  const formatted = formatDateTimeShort(normalizePrepIsoDateTime(value.trim()), locale);
  return formatted.length > 0 ? formatted : null;
}

/**
 * Returns true when an error represents suppressed access/module-disabled state that must fail closed.
 */
export function isPrepSuppressedError(
  isError: boolean,
  errorReason: MeetingActionFailureReason | null | undefined,
): boolean {
  return (
    isError &&
    (errorReason === 'module-disabled' || errorReason === 'viewer' || errorReason === 'auth')
  );
}

/**
 * Maps any MeetingActionFailureReason safely via safeMeetingErrorKey, falling back to meetings.prep.error.
 */
export function resolvePrepErrorKey(
  errorReason: MeetingActionFailureReason | null | undefined,
): PrepErrorMessageKey {
  if (!errorReason || errorReason === 'refused') {
    return 'meetings.prep.error';
  }
  const mapped: PrepErrorMessageKey | undefined = safeMeetingErrorKey(errorReason);
  if (typeof mapped !== 'string' || mapped.length === 0 || mapped === 'meetings.detail.error.refused') {
    return 'meetings.prep.error';
  }
  return mapped;
}

/**
 * Returns true only when the count badge reflects live, visible, enabled prep cards.
 */
export function shouldShowPrepCount(input: {
  isOffline: boolean;
  isLoading: boolean;
  isError: boolean;
  prepEnabled: boolean;
  visibleCardCount: number;
}): boolean {
  return (
    !input.isOffline &&
    !input.isLoading &&
    !input.isError &&
    input.prepEnabled &&
    input.visibleCardCount > 0
  );
}

/**
 * Prototype-free lookup of a card's expanded state.
 */
export function isAgendaExpanded(
  expandedByAgendaId: ReadonlyMap<string, boolean>,
  agendaId: string,
  defaultExpanded: boolean,
): boolean {
  if (expandedByAgendaId.has(agendaId)) {
    return expandedByAgendaId.get(agendaId) ?? defaultExpanded;
  }
  return defaultExpanded;
}

/**
 * Prototype-free toggle of a card's expanded state.
 */
export function toggleAgendaExpanded(
  expandedByAgendaId: ReadonlyMap<string, boolean>,
  agendaId: string,
  defaultExpanded: boolean,
): ReadonlyMap<string, boolean> {
  const next = new Map(expandedByAgendaId);
  const current = isAgendaExpanded(expandedByAgendaId, agendaId, defaultExpanded);
  next.set(agendaId, !current);
  return next;
}

/**
 * Prunes stale agenda IDs when prep cards change, preserving reference identity when nothing changed.
 */
export function pruneExpandedAgendaIds(
  expandedByAgendaId: ReadonlyMap<string, boolean>,
  validAgendaIds: ReadonlySet<string>,
): ReadonlyMap<string, boolean> {
  if (expandedByAgendaId.size === 0) return expandedByAgendaId;
  if (validAgendaIds.size === 0) return new Map();
  let changed = false;
  const next = new Map<string, boolean>();
  for (const [agendaId, expanded] of expandedByAgendaId) {
    if (validAgendaIds.has(agendaId)) {
      next.set(agendaId, expanded);
    } else {
      changed = true;
    }
  }
  return changed ? next : expandedByAgendaId;
}

/**
 * Deduplicates prep cards by normalized agendaId, sanitizes text/dates, strips blank entries,
 * and enforces defensive card/action/decision caps.
 */
export function sanitizePrepCards(
  cards: readonly UpcomingPrepCard[] | null | undefined,
  untitledFallback: string,
): SanitizedPrepCard[] {
  if (!Array.isArray(cards) || cards.length === 0) return [];
  const seenAgendaIds = new Set<string>();
  const sanitized: SanitizedPrepCard[] = [];

  for (const card of cards) {
    if (sanitized.length >= MAX_PREP_CARDS) break;
    if (!card || typeof card !== 'object') continue;
    const agendaId = normalizePrepId(card.agendaId);
    if (!agendaId) continue;
    const dedupeKey = agendaId.toLowerCase();
    if (seenAgendaIds.has(dedupeKey)) continue;
    seenAgendaIds.add(dedupeKey);

    const previousMeetingTitle = resolvePrepCardTitle(null, card.previousMeetingTitle, untitledFallback);
    const title = resolvePrepCardTitle(card.upcomingTitle, previousMeetingTitle, untitledFallback);
    const platform = sanitizePrepText(card.upcomingPlatform);
    const upcomingPlatform = platform.length > 0 ? platform : null;
    const previousMeetingId = normalizePrepId(card.previousMeetingId);
    const upcomingStartsAt = isValidPrepDateString(card.upcomingStartsAt) ? card.upcomingStartsAt.trim() : null;
    const previousMeetingDate = isValidPrepDateString(card.previousMeetingDate)
      ? card.previousMeetingDate.trim()
      : null;

    const openActions: SanitizedPrepActionItem[] = [];
    if (Array.isArray(card.openActions)) {
      for (const action of card.openActions) {
        if (openActions.length >= MAX_PREP_ACTIONS_PER_CARD) break;
        if (!action || typeof action !== 'object') continue;
        const actionTitle = sanitizePrepText(action.title);
        if (actionTitle.length === 0) continue;
        const dueDate = isValidPrepDateString(action.dueDate) ? action.dueDate.trim() : null;
        openActions.push({ title: actionTitle, dueDate });
      }
    }

    const decisions: string[] = [];
    if (Array.isArray(card.decisions)) {
      for (const decision of card.decisions) {
        if (decisions.length >= MAX_PREP_DECISIONS_PER_CARD) break;
        const cleanDecision = sanitizePrepText(decision);
        if (cleanDecision.length === 0) continue;
        decisions.push(cleanDecision);
      }
    }

    sanitized.push({
      agendaId,
      title,
      upcomingStartsAt,
      upcomingPlatform,
      previousMeetingId,
      previousMeetingTitle,
      previousMeetingDate,
      decisions,
      openActions,
    });
  }

  return sanitized;
}

/**
 * Builds a descriptive screen-reader label for the previous-meeting CTA button.
 */
export function formatPreviousMeetingCtaA11yLabel(
  ctaLabel: string,
  previousMeetingTitle: string,
): string {
  return `${ctaLabel}: ${previousMeetingTitle}`;
}

export function PreMeetingPrepCard(props: PreMeetingPrepCardProps) {
  const {
    prep,
    isLoading,
    isError,
    errorReason,
    isOffline,
    locale,
    sessionKey,
    onRetry,
    onOpenMeeting,
  } = props;
  const palette = usePalette();
  const [expandedByAgendaId, setExpandedByAgendaId] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const epochRef = useRef(0);
  const retryTapLockedRef = useRef(false);
  const retryUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openMeetingTapLockedRef = useRef(false);
  const openMeetingUnlockTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isSuppressed = isPrepSuppressedError(isError, errorReason);
  const untitledFallback = t('meetings.upcoming.untitled');
  const visibleCards = useMemo(
    () => (prep?.enabled ? sanitizePrepCards(prep.cards, untitledFallback) : []),
    [prep, untitledFallback],
  );
  const cardsUnavailable = isSuppressed || isOffline || isError || !prep?.enabled;

  const liveGuardsRef = useRef({
    isSuppressed,
    isLoading,
    isError,
    isOffline,
    cardsUnavailable,
  });
  liveGuardsRef.current = {
    isSuppressed,
    isLoading,
    isError,
    isOffline,
    cardsUnavailable,
  };

  useEffect(() => {
    return () => {
      epochRef.current += 1;
      retryTapLockedRef.current = false;
      openMeetingTapLockedRef.current = false;
      if (retryUnlockTimerRef.current !== null) {
        clearTimeout(retryUnlockTimerRef.current);
        retryUnlockTimerRef.current = null;
      }
      if (openMeetingUnlockTimerRef.current !== null) {
        clearTimeout(openMeetingUnlockTimerRef.current);
        openMeetingUnlockTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    retryTapLockedRef.current = false;
    openMeetingTapLockedRef.current = false;
    if (retryUnlockTimerRef.current !== null) {
      clearTimeout(retryUnlockTimerRef.current);
      retryUnlockTimerRef.current = null;
    }
    if (openMeetingUnlockTimerRef.current !== null) {
      clearTimeout(openMeetingUnlockTimerRef.current);
      openMeetingUnlockTimerRef.current = null;
    }
    setExpandedByAgendaId((prev) => (prev.size === 0 ? prev : new Map()));
  }, [sessionKey, cardsUnavailable]);

  useEffect(() => {
    if (visibleCards.length === 0) {
      setExpandedByAgendaId((prev) => (prev.size === 0 ? prev : new Map()));
      return;
    }
    const validIds = new Set(visibleCards.map((card) => card.agendaId));
    setExpandedByAgendaId((prev) => pruneExpandedAgendaIds(prev, validIds));
  }, [visibleCards]);

  if (isSuppressed) {
    return null;
  }

  if (!isOffline && !isLoading && !isError && !prep) {
    return null;
  }

  function toggleCard(agendaId: string, fallbackExpanded: boolean): void {
    if (liveGuardsRef.current.cardsUnavailable) return;
    setExpandedByAgendaId((prev) => toggleAgendaExpanded(prev, agendaId, fallbackExpanded));
  }

  function handleRetry(): void {
    if (
      liveGuardsRef.current.isSuppressed ||
      liveGuardsRef.current.isLoading ||
      !liveGuardsRef.current.isError ||
      liveGuardsRef.current.isOffline ||
      retryTapLockedRef.current
    ) {
      return;
    }
    const epoch = epochRef.current;
    retryTapLockedRef.current = true;
    try {
      onRetry();
    } finally {
      if (epochRef.current === epoch) {
        if (retryUnlockTimerRef.current !== null) {
          clearTimeout(retryUnlockTimerRef.current);
        }
        retryUnlockTimerRef.current = setTimeout(() => {
          retryUnlockTimerRef.current = null;
          if (epochRef.current === epoch) {
            retryTapLockedRef.current = false;
          }
        }, PREP_TAP_LOCK_MS);
      }
    }
  }

  function handleOpenMeeting(meetingId: string | null | undefined): void {
    if (
      liveGuardsRef.current.isSuppressed ||
      liveGuardsRef.current.cardsUnavailable ||
      openMeetingTapLockedRef.current
    ) {
      return;
    }
    const safeId = normalizePrepId(meetingId);
    if (!safeId) return;
    const epoch = epochRef.current;
    openMeetingTapLockedRef.current = true;
    try {
      onOpenMeeting(safeId);
    } finally {
      if (epochRef.current === epoch) {
        if (openMeetingUnlockTimerRef.current !== null) {
          clearTimeout(openMeetingUnlockTimerRef.current);
        }
        openMeetingUnlockTimerRef.current = setTimeout(() => {
          openMeetingUnlockTimerRef.current = null;
          if (epochRef.current === epoch) {
            openMeetingTapLockedRef.current = false;
          }
        }, PREP_TAP_LOCK_MS);
      }
    }
  }

  const showCountBadge = shouldShowPrepCount({
    isOffline,
    isLoading,
    isError,
    prepEnabled: Boolean(prep?.enabled),
    visibleCardCount: visibleCards.length,
  });

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <SectionHeading>{t('meetings.prep.heading')}</SectionHeading>
        {showCountBadge ? (
          <Badge label={t('meetings.prep.count', { count: String(visibleCards.length) })} tone="info" />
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
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger">
              <Body tone="danger">
                {errorReason ? t(resolvePrepErrorKey(errorReason)) : t('meetings.prep.error')}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            disabled={isLoading}
            onPress={handleRetry}
          />
        </View>
      ) : !prep?.enabled ? (
        <Body tone="muted">{t('meetings.prep.calendarDisabled')}</Body>
      ) : visibleCards.length === 0 ? (
        <View style={{ gap: 4 }}>
          <Body tone="muted">{t('meetings.prep.emptyTitle')}</Body>
          <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.prep.emptyBody')}</Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {visibleCards.map((card, idx) => {
            const isExpanded = isAgendaExpanded(expandedByAgendaId, card.agendaId, idx === 0);
            const summaryLabel = t('meetings.prep.summaryCounts', {
              actions: String(card.openActions.length),
              decisions: String(card.decisions.length),
            });
            const startLabel = formatPrepDateTime(card.upcomingStartsAt, locale);
            const previousDateLabel = formatPrepDate(card.previousMeetingDate, locale);
            const previousSummary = previousDateLabel
              ? t('meetings.prep.fromPrevious', {
                  title: card.previousMeetingTitle,
                  date: previousDateLabel,
                })
              : t('meetings.today.briefFromPrevious', {
                  title: card.previousMeetingTitle,
                });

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
                  accessibilityLabel={t('meetings.prep.toggleExpandA11y', { title: card.title })}
                  accessibilityState={{ expanded: isExpanded }}
                  onPress={() => toggleCard(card.agendaId, idx === 0)}
                  style={{ minHeight: 48, gap: 6, justifyContent: 'center' }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>{card.title}</Text>
                    <View
                      accessibilityElementsHidden
                      importantForAccessibility="no-hide-descendants"
                    >
                      <Badge label={isExpanded ? '-' : '+'} tone="info" />
                    </View>
                  </View>

                  <View style={styles.actionsRow}>
                    <Badge label={summaryLabel} tone="info" />
                    {card.upcomingPlatform ? <Badge label={card.upcomingPlatform} tone="info" /> : null}
                  </View>

                  {startLabel ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>{startLabel}</Text>
                  ) : null}

                  <Text style={[styles.meta, { color: palette.muted }]}>{previousSummary}</Text>
                </Pressable>

                {isExpanded ? (
                  <View style={{ gap: 8, paddingTop: 4 }}>
                    {card.openActions.length > 0 ? (
                      <View style={{ gap: 4 }}>
                        <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                          {t('meetings.prep.openPointsHeading')}
                        </Text>
                        {card.openActions.map((action, actionIdx) => {
                          const dueLabel = formatPrepDate(action.dueDate, locale);
                          return (
                            <Body key={`${card.agendaId}-act-${actionIdx}`}>
                              {dueLabel
                                ? `- ${action.title} (${t('meetings.prep.due', { date: dueLabel })})`
                                : `- ${action.title}`}
                            </Body>
                          );
                        })}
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

                    {card.previousMeetingId ? (
                      <SecondaryButton
                        label={t('meetings.prep.viewPreviousMeeting')}
                        accessibilityLabel={formatPreviousMeetingCtaA11yLabel(
                          t('meetings.prep.viewPreviousMeeting'),
                          card.previousMeetingTitle,
                        )}
                        onPress={() => handleOpenMeeting(card.previousMeetingId)}
                      />
                    ) : null}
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
