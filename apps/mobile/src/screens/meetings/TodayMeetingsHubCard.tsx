// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Today Meetings Hub card: displays today's scheduled calendar meetings, total overlap-merged duration,
// safe https join links, 1-tap Record/Open actions, expandable deterministic pre-meeting brief facts,
// truncation notices, and disabled-calendar prompt (issue #9769, #10515, #11305, Refs #4889).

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
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  AGENDA_LIST_MAX,
  agendaJoinUrlPlatformLabel,
  BRIEF_DEALS_MAX,
  BRIEF_DECISIONS_MAX,
  BRIEF_ITEMS_MAX,
  BRIEF_LINES_MAX,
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

export const TODAY_HUB_ITEMS_MAX = AGENDA_LIST_MAX;
export const TODAY_BRIEF_DECISIONS_MAX = BRIEF_DECISIONS_MAX;
export const TODAY_BRIEF_ITEMS_MAX = BRIEF_ITEMS_MAX;
export const TODAY_BRIEF_DEALS_MAX = BRIEF_DEALS_MAX;
export const TODAY_BRIEF_EXTRA_LINES_MAX =
  BRIEF_LINES_MAX - BRIEF_DECISIONS_MAX - BRIEF_ITEMS_MAX - BRIEF_DEALS_MAX;

const DECIMAL_MONEY_RE = /^-?\d+(?:\.\d+)?$/;

export interface NormalizedTodayItem {
  key: string;
  item: MeetingsTodayItem;
}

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
  onOpenMeeting: (meetingId: string) => void | Promise<unknown>;
  onRecordEvent: (event: UpcomingAgendaEvent) => void | Promise<unknown>;
  onOpenPersonalSettings: () => void | Promise<unknown>;
  onRetry: () => void | Promise<unknown>;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function runWithTapLock(
  lockRef: { current: boolean },
  epochRef: { current: number },
  fn: () => unknown,
): void {
  if (lockRef.current) return;
  const epoch = epochRef.current;
  lockRef.current = true;
  let releasedByPromise = false;
  try {
    const result = fn();
    if (isPromiseLike(result)) {
      releasedByPromise = true;
      void Promise.resolve(result).then(
        () => {
          if (epochRef.current === epoch) {
            lockRef.current = false;
          }
        },
        () => {
          if (epochRef.current === epoch) {
            lockRef.current = false;
          }
        },
      );
    }
  } finally {
    if (!releasedByPromise) {
      queueMicrotask(() => {
        if (epochRef.current === epoch) {
          lockRef.current = false;
        }
      });
    }
  }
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

/** Normalizes a calendar event ID into a trimmed lowercase key, or null when malformed/blank. */
export function normalizeTodayEventKey(rawId: unknown): string | null {
  const cleaned = sanitizeHermesDisplayLine(rawId).toLowerCase();
  return cleaned.length > 0 ? cleaned : null;
}

/** Normalizes pending agenda event UUIDs into a trimmed lowercase set for case-insensitive matching. */
export function normalizePendingAgendaIds(
  pendingAgendaIds: ReadonlySet<string> | undefined,
): ReadonlySet<string> {
  const normalized = new Set<string>();
  if (!pendingAgendaIds) return normalized;
  for (const rawId of pendingAgendaIds) {
    const key = normalizeTodayEventKey(rawId);
    if (key !== null) {
      normalized.add(key);
    }
  }
  return normalized;
}

/** Deduplicates Today Hub items by normalized event key, skipping malformed/blank IDs and bounding count. */
export function deduplicateTodayItems(
  items: readonly MeetingsTodayItem[] | null | undefined,
): readonly NormalizedTodayItem[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const seen = new Set<string>();
  const out: NormalizedTodayItem[] = [];
  for (const item of items) {
    if (out.length >= TODAY_HUB_ITEMS_MAX) break;
    if (
      !item ||
      typeof item !== 'object' ||
      !item.event ||
      typeof item.event !== 'object' ||
      !item.brief ||
      typeof item.brief !== 'object'
    ) {
      continue;
    }
    const key = normalizeTodayEventKey(item.event.id);
    if (key === null || seen.has(key)) continue;
    seen.add(key);
    out.push({ key, item });
  }
  return out;
}

/** Scrubs and NFC-normalizes a meeting title on Hermes, falling back when empty or invisible-only. */
export function resolveMeetingDisplayTitle(
  rawTitle: string | null | undefined,
  fallbackTitle: string,
): string {
  const cleaned = sanitizeHermesDisplayLine(rawTitle);
  if (cleaned.length > 0) return cleaned;
  const cleanFallback = sanitizeHermesDisplayLine(fallbackTitle);
  return cleanFallback.length > 0 ? cleanFallback : fallbackTitle;
}

/** Normalizes a meeting identifier, returning null when missing or blank/invisible-only. */
export function normalizeMeetingId(
  meetingId: string | null | undefined,
): string | null {
  const cleaned = sanitizeHermesDisplayLine(meetingId);
  return cleaned.length > 0 ? cleaned : null;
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

/**
 * Scrubs invisible/control characters on Hermes and returns a validated finite decimal string
 * (optional leading `-`, digits with optional `.` decimals), or null when malformed.
 */
export function sanitizeDecimalMoneyAmount(amount: unknown): string | null {
  const cleaned = sanitizeHermesDisplayLine(amount);
  if (cleaned === '' || !DECIMAL_MONEY_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/** Returns true when a deal money amount is a finite decimal string safe for display formatting. */
export function hasNonBlankMoneyAmount(amount: unknown): amount is string {
  return sanitizeDecimalMoneyAmount(amount) !== null;
}

/** Prunes expanded brief IDs using normalized event keys so removed or recased IDs do not accumulate. */
export function pruneExpandedBriefIds(
  expanded: ReadonlySet<string>,
  items: readonly MeetingsTodayItem[] | null | undefined,
): ReadonlySet<string> {
  if (expanded.size === 0) return expanded;
  const deduped = deduplicateTodayItems(items);
  if (deduped.length === 0) return new Set();
  const activeKeys = new Set<string>();
  for (const entry of deduped) {
    activeKeys.add(entry.key);
  }
  let changed = false;
  const next = new Set<string>();
  for (const rawId of expanded) {
    const key = normalizeTodayEventKey(rawId);
    if (key !== null && activeKeys.has(key)) {
      if (key !== rawId || next.has(key)) {
        changed = true;
      }
      next.add(key);
    } else {
      changed = true;
    }
  }
  return changed ? next : expanded;
}

/** Sanitizes, filters, and bounds non-core brief lines (`extraLines`) on Hermes. */
export function sanitizeBriefExtraLines(
  briefLines: readonly MeetingBriefLine[] | null | undefined,
): readonly { key: string; text: string }[] {
  if (!Array.isArray(briefLines) || briefLines.length === 0) return [];
  const out: Array<{ key: string; text: string }> = [];
  for (let idx = 0; idx < briefLines.length; idx += 1) {
    if (out.length >= TODAY_BRIEF_EXTRA_LINES_MAX) break;
    const line = briefLines[idx];
    if (
      !line ||
      line.kind === 'decision' ||
      line.kind === 'item' ||
      line.kind === 'deal'
    ) {
      continue;
    }
    const text = sanitizeHermesDisplayLine(line.text);
    if (text === '') continue;
    out.push({
      key: `extra-${line.n}-${idx}`,
      text: `- ${text}`,
    });
  }
  return out;
}

/** Builds a per-meeting accessible label for the pre-meeting brief toggle button. */
export function formatBriefToggleA11yLabel(
  toggleLabel: string,
  displayTitle: string,
): string {
  const cleanToggle = sanitizeHermesDisplayLine(toggleLabel);
  const cleanTitle = sanitizeHermesDisplayLine(displayTitle);
  return `${cleanToggle}: ${cleanTitle}`;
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
  const previousMeetingId = normalizeMeetingId(brief.previous?.meetingId);
  const customerName = sanitizeHermesDisplayLine(brief.customer?.name);

  const sanitizedDecisions: string[] = [];
  if (Array.isArray(brief.decisions)) {
    for (const rawDecision of brief.decisions) {
      if (sanitizedDecisions.length >= TODAY_BRIEF_DECISIONS_MAX) break;
      const text = sanitizeHermesDisplayLine(rawDecision);
      if (text !== '') {
        sanitizedDecisions.push(text);
      }
    }
  }

  const sanitizedItems: Array<{ key: string; text: string }> = [];
  if (Array.isArray(brief.items)) {
    for (let idx = 0; idx < brief.items.length; idx += 1) {
      if (sanitizedItems.length >= TODAY_BRIEF_ITEMS_MAX) break;
      const actionItem = brief.items[idx];
      if (!actionItem || typeof actionItem !== 'object') continue;
      const title = sanitizeHermesDisplayLine(actionItem.title);
      if (title === '') continue;
      const rawDue = actionItem.due ?? actionItem.whenDate;
      const formattedDue =
        typeof rawDue === 'string'
          ? sanitizeHermesDisplayLine(
              formatIsoDayForLocale(sanitizeHermesDisplayLine(rawDue), locale),
            )
          : '';
      const dueSuffix =
        formattedDue !== ''
          ? ` (${t('meetings.detail.brief.dueOn', { date: formattedDue })})`
          : '';
      const itemKey = normalizeTodayEventKey(actionItem.id);
      sanitizedItems.push({
        key: itemKey !== null ? `${itemKey}-${idx}` : `item-${idx}`,
        text: `- ${title}${dueSuffix}`,
      });
    }
  }

  const sanitizedDeals: Array<{ key: string; text: string }> = [];
  if (Array.isArray(brief.deals)) {
    for (let idx = 0; idx < brief.deals.length; idx += 1) {
      if (sanitizedDeals.length >= TODAY_BRIEF_DEALS_MAX) break;
      const deal = brief.deals[idx];
      if (!deal || typeof deal !== 'object') continue;
      const title = sanitizeHermesDisplayLine(deal.title);
      if (title === '') continue;
      const detailParts: string[] = [];
      const dealStage = sanitizeHermesDisplayLine(deal.stage);
      if (dealStage !== '') detailParts.push(dealStage);
      const cleanAmount = sanitizeDecimalMoneyAmount(deal.amount);
      if (cleanAmount !== null) {
        const formattedAmount = sanitizeHermesDisplayLine(
          formatBriefMoneyDisplay(cleanAmount, 'VND'),
        );
        if (formattedAmount !== '') {
          detailParts.push(formattedAmount);
        }
      }
      const suffix = detailParts.length > 0 ? ` (${detailParts.join(' · ')})` : '';
      const dealKey = normalizeTodayEventKey(deal.id);
      sanitizedDeals.push({
        key: dealKey !== null ? `${dealKey}-${idx}` : `deal-${idx}`,
        text: `- ${title}${suffix}`,
      });
    }
  }

  const sanitizedExtraLines = sanitizeBriefExtraLines(briefLines);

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

      {sanitizedDecisions.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {t('meetings.detail.brief.decisions')}
          </Text>
          {sanitizedDecisions.map((decision, idx) => (
            <Body key={`dec-${idx}`}>{`- ${decision}`}</Body>
          ))}
        </View>
      ) : null}

      {sanitizedItems.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {t('meetings.detail.brief.items')}
          </Text>
          {sanitizedItems.map((actionItem) => (
            <Body key={actionItem.key}>{actionItem.text}</Body>
          ))}
        </View>
      ) : null}

      {sanitizedDeals.length > 0 ? (
        <View style={{ gap: 4 }}>
          <Text
            accessibilityRole="header"
            style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}
          >
            {customerName !== ''
              ? t('meetings.detail.brief.deals', { name: customerName })
              : t('meetings.detail.brief.dealsNoName')}
          </Text>
          {sanitizedDeals.map((deal) => (
            <Body key={deal.key}>{deal.text}</Body>
          ))}
        </View>
      ) : null}

      {sanitizedExtraLines.length > 0 ? (
        <View style={{ gap: 4 }}>
          {sanitizedExtraLines.map((line) => (
            <Body key={line.key}>{line.text}</Body>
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
  const openMeetingTapLockedRef = useRef(false);
  const settingsTapLockedRef = useRef(false);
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
  const dedupedItems = useMemo(() => deduplicateTodayItems(todayItems), [todayItems]);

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
      openMeetingTapLockedRef.current = false;
      settingsTapLockedRef.current = false;
      recordTapLockedRef.current = false;
      retryTapLockedRef.current = false;
    };
  }, []);

  useEffect(() => {
    epochRef.current += 1;
    joinSeqRef.current += 1;
    joiningEventIdRef.current = null;
    openMeetingTapLockedRef.current = false;
    settingsTapLockedRef.current = false;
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
    if (
      liveGuardsRef.current.failClosed ||
      liveGuardsRef.current.isLoading ||
      retryTapLockedRef.current
    ) {
      return;
    }
    runWithTapLock(retryTapLockedRef, epochRef, () => onRetry());
  }

  function handleOpenPersonalSettings(): void {
    if (liveGuardsRef.current.failClosed || settingsTapLockedRef.current) {
      return;
    }
    runWithTapLock(settingsTapLockedRef, epochRef, () => onOpenPersonalSettings());
  }

  function handleOpenMeeting(meetingId: string | null | undefined): void {
    if (liveGuardsRef.current.failClosed || openMeetingTapLockedRef.current) {
      return;
    }
    const safeId = normalizeMeetingId(meetingId);
    if (!safeId) return;
    runWithTapLock(openMeetingTapLockedRef, epochRef, () => onOpenMeeting(safeId));
  }

  function handleRecordEvent(
    event: UpcomingAgendaEvent,
    isPendingUpload: boolean,
    recordedMeetingId: string | null,
  ): void {
    const liveEventKey = normalizeTodayEventKey(event.id);
    const livePendingUpload =
      isPendingUpload ||
      (liveEventKey !== null &&
        liveGuardsRef.current.normalizedPendingAgendaIds.has(liveEventKey));
    if (
      liveGuardsRef.current.failClosed ||
      liveGuardsRef.current.isRecordingActive ||
      livePendingUpload ||
      Boolean(recordedMeetingId) ||
      recordTapLockedRef.current
    ) {
      return;
    }
    runWithTapLock(recordTapLockedRef, epochRef, () => onRecordEvent(event));
  }

  function toggleBrief(rawEventId: string): void {
    if (liveGuardsRef.current.failClosed) return;
    const eventKey = normalizeTodayEventKey(rawEventId);
    if (eventKey === null) return;
    setExpandedBriefIds((prev) => {
      const next = new Set(prev);
      if (next.has(eventKey)) {
        next.delete(eventKey);
      } else {
        next.add(eventKey);
      }
      return next;
    });
  }

  async function handleJoinMeeting(
    rawEventId: string,
    rawJoinUrl: string | null,
  ): Promise<void> {
    if (liveGuardsRef.current.failClosed) return;
    const eventKey = normalizeTodayEventKey(rawEventId);
    if (eventKey === null) return;
    if (joiningEventIdRef.current !== null) return;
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

    joiningEventIdRef.current = eventKey;
    setJoiningEventId(eventKey);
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
          <LinkButton label={t('meetings.today.settingsShort')} onPress={handleOpenPersonalSettings} />
        </View>
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="danger">
            <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
          </Banner>
        </View>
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
            <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
              <Banner tone="danger">
                <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
              </Banner>
            </View>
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
          onPress={handleOpenPersonalSettings}
        />
      </View>
    );
  }

  const safeTotalMinutes = toSafeNonNegativeInt(today.totalMinutes);
  const durationLabel = formatTodayDuration(safeTotalMinutes, locale);
  const safeBriefsFor = toSafePositiveIntOrNull(today.briefsFor);
  const isAnyJoinInFlight = joiningEventId !== null;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.row}>
        <View style={{ flex: 1, gap: 4 }}>
          <SectionHeading>{t('meetings.today.heading')}</SectionHeading>
          {dedupedItems.length > 0 ? (
            <View style={{ alignSelf: 'flex-start' }}>
              <Badge
                label={t('meetings.today.summaryBadge', {
                  count: String(dedupedItems.length),
                  duration: durationLabel,
                })}
                tone="info"
              />
            </View>
          ) : null}
        </View>
        <LinkButton label={t('meetings.today.settingsShort')} onPress={handleOpenPersonalSettings} />
      </View>

      {isError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Banner tone="danger">
              <Body tone="danger">{t(safeMeetingErrorKey(errorReason ?? 'refused'))}</Body>
            </Banner>
          </View>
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

      {isRecordingActive && dedupedItems.length > 0 ? (
        <Body tone="muted">{t('meetings.upcoming.recordingActiveHint')}</Body>
      ) : null}

      {dedupedItems.length === 0 ? (
        <Body tone="muted">{t('meetings.today.empty')}</Body>
      ) : (
        <View style={{ gap: 10 }}>
          {dedupedItems.map(({ key: eventKey, item }) => {
            const { event, brief } = item;
            const displayTitle = resolveMeetingDisplayTitle(
              event.title,
              t('meetings.upcoming.untitled'),
            );
            const timeLabel = formatTodayEventTimeRange(event.startsAt, event.endsAt);
            const platformLabel = agendaJoinUrlPlatformLabel(event.joinUrl);
            const safeUrl = safeAgendaJoinUrl(event.joinUrl);
            const recordedMeetingId = normalizeMeetingId(event.meetingId);
            const isPendingUpload =
              !recordedMeetingId && normalizedPendingAgendaIds.has(eventKey);
            const showRecordCta = !recordedMeetingId && !isPendingUpload;
            const safeInvitees = toSafeNonNegativeInt(event.invitees);
            const briefLines = !brief.empty ? buildMeetingBriefLines(brief) : [];
            const hasBrief = !brief.empty && briefLines.length > 0;
            const briefExpanded = hasBrief && expandedBriefIds.has(eventKey);
            const briefToggleLabel = briefExpanded
              ? t('meetings.today.briefHide')
              : t('meetings.today.briefShow', { count: String(briefLines.length) });
            const isJoiningThisEvent = joiningEventId === eventKey;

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
                      disabled={isAnyJoinInFlight}
                      busy={isJoiningThisEvent}
                      onPress={() => void handleJoinMeeting(eventKey, event.joinUrl)}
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
                      onPress={() => toggleBrief(eventKey)}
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
          {t('meetings.today.moreEvents', { count: String(dedupedItems.length) })}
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
