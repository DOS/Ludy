// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Open Actions tab: quick-triage filters (All/Mine/Unassigned/Overdue), debounced keyword &
// entity filters, flat/meeting/owner grouping, 1-tap plain-text checklist share, on-demand
// "What to do first?" (`meetings.openFocus.pick`), 1-tap Accept, and recorder-only Dismiss (#9217, #9700).

import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  Share,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { SessionState } from '../../auth/session.ts';
import { createSharePort, type SharePort } from '../../platform/share.ts';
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
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  acceptOpenActionItem,
  dismissMeetingActionItem,
  loadOpenActionItems,
  pickOpenActionsFocus,
  type LoadedOpenActionItems,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canDismissOpenAction,
  clearRevokedMeetingsQueries,
  createMeetingSearchDebouncer,
  mapOpenFocusWhyKey,
  MEETING_SEARCH_DEBOUNCE_MS,
  mergeOpenActionPages,
  nextOpenActionsOffset,
  OPEN_ACTIONS_PAGE_LIMIT,
  OPEN_ACTIONS_SEARCH_MAX,
  OPEN_ACTIONS_WORDS_MAX,
  openActionTaskStatusLabelKey,
  resolveOpenActionAcceptState,
  safeMeetingErrorKey,
  type ChartPosition,
  type OpenActionItemRow,
  type OpenActionOwnerScope,
  type OpenFocusAnswer,
} from './model.ts';
import {
  buildOpenActionsFlatListItems,
  countOpenActionsSearchWords,
  formatOpenActionsChecklistForShare,
  hasActiveOpenActionsFilters,
  hasActiveOpenActionsQueryFilters,
  normalizeOpenActionsSearchQuery,
  OPEN_ACTIONS_GROUP_MODES,
  type OpenActionsGroupMode,
  type OpenActionsListEntry,
} from './open-actions-filters.ts';
import { toggleMobileActionTaskStatus } from './today-checklist-actions.ts';
import {
  getRegisteredTodayChecklistCache,
  type CachedTodayChecklistSnapshot,
} from './today-checklist-cache.ts';
import {
  computeLiveOpenActionsOverdueCount,
  getTodayChecklistCopy,
  isActionRowMine,
  mergeRetainedCompletedRows,
  nextOptimisticTaskStatusMap,
  reconcileOptimisticCompletedAfterFetch,
  revertOptimisticTaskStatusMap,
  isActionRowOptimisticallyDone,
  type MobileActionTaskToggleStatus,
  type OptimisticTaskStatusMap,
  type RetainedCompletedRowsMap,
} from './today-checklist-model.ts';
import { copyOrShareQuoteText } from './transcript-search.ts';

export interface OpenActionsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  sharePort?: SharePort;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onAllCountChange?: (count: number | null) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
};

const OPEN_ACTIONS_RETRY_AFTER_MAX_SECONDS = 86_400;
const OPEN_ACTIONS_YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const OPEN_ACTIONS_ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2})(?::?(\d{2}))?)?$/;

function createStaleSessionError(): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
  });
}

/**
 * Identifies internal `stale-session` query aborts thrown on tenant, user, or epoch mismatch
 * so danger banners and count resets suppress internal aborts during sign-out or account switch (#11654).
 */
export function isStaleOpenActionsSessionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    message?: unknown;
    reason?: unknown;
    isStaleSession?: unknown;
  };
  return (
    candidate.isStaleSession === true ||
    (candidate.message === 'stale-session' && candidate.reason === undefined)
  );
}

/**
 * Clamps a retry-after duration to a finite positive integer (rounded up, capped at 24h)
 * or `null` when missing, non-finite, zero, or negative (#11654).
 */
export function clampOpenActionsRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const rounded = Math.ceil(value);
  if (!Number.isFinite(rounded) || rounded <= 0) return null;
  return Math.min(rounded, OPEN_ACTIONS_RETRY_AFTER_MAX_SECONDS);
}

/**
 * Clamps an untrusted count to a finite non-negative safe integer (`0` for non-finite or negative values) (#11654).
 */
export function clampOpenActionsCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const floored = Math.floor(value);
  return Number.isSafeInteger(floored) && floored > 0 ? floored : 0;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const ms = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(ms)) return false;
  const probe = new Date(ms);
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() + 1 === month &&
    probe.getUTCDate() === day
  );
}

/**
 * Validates and formats an Open Actions date (`whenDate` or `heldAt`), returning `''` for
 * non-string, blank, invalid calendar (e.g. `2026-02-31`), out-of-range, or unparseable inputs (#11654).
 */
export function formatOpenActionsDate(value: unknown, locale: Locale): string {
  const cleaned = sanitizeHermesDisplayLine(value);
  if (cleaned.length === 0) return '';
  const ymd = OPEN_ACTIONS_YMD_RE.exec(cleaned);
  if (ymd?.[1] && ymd[2] && ymd[3]) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (!isValidCalendarDate(year, month, day)) return '';
    return sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
  }
  const iso = OPEN_ACTIONS_ISO_DATETIME_RE.exec(cleaned);
  if (iso?.[1] && iso[2] && iso[3] && iso[4] && iso[5]) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (!isValidCalendarDate(year, month, day)) return '';
    const hour = Number(iso[4]);
    const minute = Number(iso[5]);
    const second = iso[6] !== undefined ? Number(iso[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) return '';
    if (iso[9] !== undefined) {
      const offsetHour = Number(iso[9]);
      const offsetMinute = iso[10] !== undefined ? Number(iso[10]) : 0;
      if (offsetHour > 23 || offsetMinute > 59) return '';
    }
    const parsed = new Date(cleaned);
    if (!Number.isFinite(parsed.getTime())) return '';
    const formatted = sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
    return formatted.toLowerCase() === 'invalid date' ? '' : formatted;
  }
  return '';
}

function purgeOpenActionsScopeQueries(
  targetQc: Pick<ReturnType<typeof useQueryClient>, 'removeQueries'>,
  scope: { serverUrl: string; orgSlug: string },
): void {
  if (
    typeof scope.serverUrl !== 'string' ||
    scope.serverUrl.trim().length === 0 ||
    typeof scope.orgSlug !== 'string' ||
    scope.orgSlug.trim().length === 0
  ) {
    return;
  }
  if (typeof targetQc.removeQueries !== 'function') return;
  try {
    clearRevokedMeetingsQueries(targetQc, {
      serverUrl: scope.serverUrl,
      orgSlug: scope.orgSlug,
    });
  } catch {
    // Never block teardown or session switches on query cache removal errors.
  }
}

export interface OpenActionsQueryScope {
  openActionsPrefix: readonly ['meetings', 'open-actions', string, string, string];
  prepPrefix: readonly ['meetings', 'prep', string, string, string];
  digestPrefix: readonly ['meetings', 'digest', string, string, string];
  detailKey: (meetingId: string) => readonly ['meetings', 'detail', string, string, string, string];
}

export function isOpenActionsRevocationReason(
  reason: MeetingActionFailureReason | undefined,
): reason is 'module-disabled' | 'auth' {
  return reason === 'module-disabled' || reason === 'auth';
}

/**
 * Fail-closed user binding: rejects missing/blank userId or an unbound session (`boundUserId === null`),
 * comparing trimmed non-empty user IDs (#10526, #11654).
 */
export function isOpenActionsBoundUser(
  boundUserId: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof boundUserId !== 'string' || typeof userId !== 'string') return false;
  const trimmedBound = boundUserId.trim();
  const trimmedUser = userId.trim();
  return trimmedBound.length > 0 && trimmedUser.length > 0 && trimmedBound === trimmedUser;
}

/**
 * Fail-closed tenant-session binding check for OpenActionsView (#10526).
 */
export function isOpenActionsSessionBound(input: {
  sessionState: SessionState;
  boundUserId: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  return (
    typeof input.serverUrl === 'string' &&
    input.serverUrl.trim().length > 0 &&
    typeof input.orgSlug === 'string' &&
    input.orgSlug.trim().length > 0 &&
    input.sessionState.status === 'active' &&
    !input.sessionState.readOnly &&
    input.sessionState.serverUrl === input.serverUrl &&
    input.sessionState.orgSlug === input.orgSlug &&
    isOpenActionsBoundUser(input.boundUserId, input.userId)
  );
}

/**
 * Gates OpenActions list fetches on active tab, non-viewer role, online mode, and bound tenant session.
 */
export function isOpenActionsQueryEnabled(input: {
  isReadOnly: boolean;
  isActiveTab: boolean;
  role: OrgRole;
  sessionBound: boolean;
}): boolean {
  return !input.isReadOnly && input.isActiveTab && input.role !== 'viewer' && input.sessionBound;
}

/**
 * Fences `onKernelError` forwarding so late 401/403 responses from an unmounted view or superseded
 * epoch/org/account cannot log out or poison the active session (#10526).
 */
export function shouldReportOpenActionsKernelError(input: {
  mounted: boolean;
  currentEpoch: number;
  startEpoch: number;
  currentScope?: string;
  activeScope?: string;
  sessionState: SessionState;
  boundUserId: string | null;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): boolean {
  if (!input.mounted || input.currentEpoch !== input.startEpoch) {
    return false;
  }
  if (
    input.currentScope !== undefined &&
    input.activeScope !== undefined &&
    input.currentScope !== input.activeScope
  ) {
    return false;
  }
  return isOpenActionsSessionBound({
    sessionState: input.sessionState,
    boundUserId: input.boundUserId,
    serverUrl: input.serverUrl,
    orgSlug: input.orgSlug,
    userId: input.userId,
  });
}

/**
 * Builds tenant-and-user-scoped React Query keys for row invalidation; returns null when unbound.
 */
export function buildOpenActionsQueryScope(input: {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
}): OpenActionsQueryScope | null {
  if (
    typeof input.serverUrl !== 'string' ||
    input.serverUrl.trim().length === 0 ||
    typeof input.orgSlug !== 'string' ||
    input.orgSlug.trim().length === 0 ||
    typeof input.userId !== 'string' ||
    input.userId.trim().length === 0
  ) {
    return null;
  }
  const server = input.serverUrl;
  const org = input.orgSlug;
  const user = input.userId;
  return {
    openActionsPrefix: ['meetings', 'open-actions', server, org, user] as const,
    prepPrefix: ['meetings', 'prep', server, org, user] as const,
    digestPrefix: ['meetings', 'digest', server, org, user] as const,
    detailKey: (meetingId: string) => ['meetings', 'detail', server, org, user, meetingId] as const,
  };
}

/**
 * Fences debounced search timer callbacks so a late timer after unmount, scope change, or cache epoch
 * bump cannot overwrite `debouncedQuery` for a newer session (#10526).
 */
export function shouldCommitOpenActionsDebouncedQuery(input: {
  mounted: boolean;
  currentScope: string;
  activeScope: string;
  currentEpoch: number;
  startEpoch: number;
}): boolean {
  return (
    input.mounted &&
    input.currentScope === input.activeScope &&
    input.currentEpoch === input.startEpoch
  );
}

export function shouldClearOpenFocusAnswerOnFailure(reason: MeetingActionFailureReason): boolean {
  return (
    reason === 'ai-budget' ||
    reason === 'ai-stopped' ||
    reason === 'open-focus-off' ||
    reason === 'vy-not-allowed' ||
    reason === 'module-disabled' ||
    reason === 'auth'
  );
}

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

function OpenActionCard(props: {
  row: OpenActionItemRow;
  role: OrgRole;
  locale: Locale;
  isReadOnly: boolean;
  chartPositions: readonly ChartPosition[];
  acceptedLocally: boolean;
  isCompleted: boolean;
  acceptBusy: boolean;
  dismissBusy: boolean;
  toggleBusy: boolean;
  anyBusy: boolean;
  feedback: { tone: 'info' | 'danger'; text: string } | null;
  onAccept: (row: OpenActionItemRow, positionId: string | null) => void;
  onDismiss: (row: OpenActionItemRow) => void;
  onToggleStatus: (row: OpenActionItemRow, nextStatus: MobileActionTaskToggleStatus) => void;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const {
    row,
    role,
    locale,
    isReadOnly,
    chartPositions,
    acceptedLocally,
    isCompleted,
    acceptBusy,
    dismissBusy,
    toggleBusy,
    anyBusy,
    feedback,
    onAccept,
    onDismiss,
    onToggleStatus,
    onOpenMeeting,
  } = props;
  const palette = usePalette();
  const checklistCopy = useMemo(() => getTodayChecklistCopy(locale), [locale]);
  const state = useMemo(
    () => resolveOpenActionAcceptState(row, { role, chartPositions }),
    [row, role, chartPositions],
  );
  const [selectedSeatId, setSelectedSeatId] = useState<string | null>(state.preselectedSeatId);

  useEffect(() => {
    setSelectedSeatId((prev) => {
      if (state.preselectedSeatId) return state.preselectedSeatId;
      if (prev && state.selectableSeats.some((s) => s.id === prev)) return prev;
      return null;
    });
  }, [state.preselectedSeatId, state.selectableSeats]);

  const isAccepted = state.isAccepted || acceptedLocally;
  const dismissible = canDismissOpenAction(row, role);
  const whoText = sanitizeHermesDisplayLine(row.who);
  const whenText = sanitizeHermesDisplayLine(row.when);
  const titleText = sanitizeHermesDisplayLine(row.title);
  const meetingTitleText = sanitizeHermesDisplayLine(row.meetingTitle);
  const assigneeSeatText = sanitizeHermesDisplayLine(row.assigneeSeat);
  const dueLabel = formatOpenActionsDate(row.whenDate, locale) || whenText;
  const heldAtLabel = formatOpenActionsDate(row.heldAt, locale);
  const meetingLabel =
    meetingTitleText && heldAtLabel
      ? `${meetingTitleText} (${heldAtLabel})`
      : meetingTitleText || heldAtLabel;
  const preselectedSeat =
    state.preselectedSeatId
      ? state.offeredSeats.find((s) => s.id === state.preselectedSeatId) ?? null
      : null;
  const preselectedSeatTitle = preselectedSeat
    ? sanitizeHermesDisplayLine(preselectedSeat.title)
    : '';

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.actionsRow}>
        {row.overdue && !isCompleted ? (
          <Badge label={t('meetings.openActions.overdueBadge')} tone="danger" />
        ) : null}
        {isAccepted ? (
          isCompleted ? (
            <Badge label={checklistCopy.doneBadge} tone="success" />
          ) : row.taskHidden ? (
            <Badge label={t('meetings.openActions.statusHidden')} tone="info" />
          ) : row.taskStatus ? (
            <Badge label={t(openActionTaskStatusLabelKey(row.taskStatus))} tone="success" />
          ) : (
            <Badge label={t('meetings.detail.acceptedBadge')} tone="success" />
          )
        ) : (
          <Badge label={t('meetings.openActions.unassignedBadge')} tone="warn" />
        )}
        {row.flags.includes('contact_in_title') ? (
          <Badge label={t('meetings.detail.flagContact')} tone="warn" />
        ) : null}
        {row.flags.includes('asked_aloud') ? (
          <Badge label={t('meetings.detail.flagAskedAloud')} tone="info" />
        ) : null}
        {row.links.map((link, idx) => {
          const cleanLinkName = sanitizeHermesDisplayLine(link.name);
          if (cleanLinkName.length === 0) return null;
          return (
            <Badge
              key={`${row.id}-lnk-${link.kind}-${link.id}-${idx}`}
              label={cleanLinkName}
              tone="info"
            />
          );
        })}
      </View>

      <Text style={[styles.cardTitle, { color: palette.text }]}>{titleText}</Text>

      {whoText ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.whoLabel', { who: whoText })}
        </Text>
      ) : null}

      {isAccepted && assigneeSeatText ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.seatLabel', { seat: assigneeSeatText })}
        </Text>
      ) : null}

      {dueLabel ? (
        <Text style={[styles.meta, { color: row.overdue ? palette.danger : palette.muted }]}>
          {t('meetings.detail.whenLabel', { when: dueLabel })}
        </Text>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={sanitizeHermesDisplayLine(
          t('meetings.openActions.openMeeting', { title: meetingTitleText }),
        )}
        onPress={() => onOpenMeeting(row.meetingId)}
        style={{
          minHeight: 48,
          minWidth: 48,
          justifyContent: 'center',
          alignSelf: 'flex-start',
          paddingVertical: 4,
        }}
      >
        <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
          {meetingLabel}
        </Text>
      </Pressable>

      {!isAccepted ? (
        !state.canAcceptRole ? (
          <Body tone="muted">{t('meetings.detail.viewerReadOnly')}</Body>
        ) : isReadOnly ? (
          <Body tone="muted">{t('meetings.detail.offlineReadOnly')}</Body>
        ) : (
          <View style={{ gap: 8, marginTop: 2 }}>
            {preselectedSeat ? (
              preselectedSeatTitle ? (
                <Text style={[styles.meta, { color: palette.text }]}>
                  {t('meetings.detail.seatLabel', { seat: preselectedSeatTitle })}
                </Text>
              ) : null
            ) : state.selectableSeats.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.detail.pickSeatHint')}</Text>
                <View style={styles.actionsRow}>
                  {state.selectableSeats.map((seat) => {
                    const cleanSeatTitle = sanitizeHermesDisplayLine(seat.title);
                    if (cleanSeatTitle.length === 0) return null;
                    return (
                      <ChoiceChip
                        key={seat.id}
                        label={cleanSeatTitle}
                        selected={selectedSeatId === seat.id}
                        disabled={anyBusy}
                        onPress={() => setSelectedSeatId(seat.id)}
                      />
                    );
                  })}
                </View>
              </View>
            ) : (
              <Body tone="muted">{t('meetings.detail.noSeatAvailable')}</Body>
            )}

            <View style={styles.actionsRow}>
              <PrimaryButton
                label={acceptBusy ? t('meetings.detail.accepting') : t('meetings.detail.acceptButton')}
                accessibilityLabel={sanitizeHermesDisplayLine(
                  t('meetings.detail.acceptA11y', { title: titleText }),
                )}
                busy={acceptBusy}
                disabled={anyBusy || !selectedSeatId || titleText.length === 0}
                onPress={() => onAccept(row, selectedSeatId)}
              />
              {dismissible ? (
                <SecondaryButton
                  label={dismissBusy ? t('meetings.openActions.dismissing') : t('meetings.openActions.dismissButton')}
                  accessibilityLabel={sanitizeHermesDisplayLine(
                    t('meetings.openActions.dismissA11y', { title: titleText }),
                  )}
                  busy={dismissBusy}
                  disabled={anyBusy}
                  onPress={() => onDismiss(row)}
                />
              ) : null}
            </View>
          </View>
        )
      ) : !row.taskHidden ? (
        role === 'viewer' ? (
          <Body tone="muted">{t('meetings.detail.viewerReadOnly')}</Body>
        ) : (
          <View style={styles.actionsRow}>
            {isCompleted ? (
              <SecondaryButton
                label={toggleBusy ? checklistCopy.reopeningButton : checklistCopy.reopenButton}
                accessibilityLabel={checklistCopy.reopenA11y(titleText)}
                accessibilityHint={isReadOnly ? checklistCopy.offlineMutationHint : undefined}
                busy={toggleBusy}
                disabled={isReadOnly || anyBusy}
                onPress={() => onToggleStatus(row, 'todo')}
              />
            ) : (
              <PrimaryButton
                label={toggleBusy ? checklistCopy.completingButton : checklistCopy.completeButton}
                accessibilityLabel={checklistCopy.completeA11y(titleText)}
                accessibilityHint={isReadOnly ? checklistCopy.offlineMutationHint : undefined}
                busy={toggleBusy}
                disabled={isReadOnly || anyBusy}
                onPress={() => onToggleStatus(row, 'done')}
              />
            )}
          </View>
        )
      ) : null}

      {feedback ? (
        <Banner
          tone={feedback.tone === 'danger' ? 'danger' : 'info'}
          accessibilityRole={feedback.tone === 'danger' ? 'alert' : 'summary'}
          accessibilityLiveRegion="polite"
        >
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>
            {sanitizeHermesDisplayLine(feedback.text)}
          </Body>
        </Banner>
      ) : null}
    </View>
  );
}

function OpenFocusPanel(props: {
  answer: OpenFocusAnswer;
  locale: Locale;
  onOpenMeeting: (meetingId: string) => void;
  onClose: () => void;
}) {
  const { answer, locale, onOpenMeeting, onClose } = props;
  const palette = usePalette();
  const safeRows = clampOpenActionsCount(answer.rows);
  const safeOffered = clampOpenActionsCount(answer.offered);
  const safeDropped = clampOpenActionsCount(answer.dropped);
  const skippedContacts = Math.max(0, safeRows - safeOffered);

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>
          {answer.by === 'vy'
            ? t('meetings.openActions.focus.byVy')
            : t('meetings.openActions.focus.byRules')}
        </SectionHeading>
        <Badge
          label={answer.by === 'vy' ? t('meetings.digest.vyAiBadge') : t('meetings.openActions.focus.byRules')}
          tone={answer.by === 'vy' ? 'info' : 'warn'}
        />
      </View>

      {answer.by === 'rules' ? (
        <Body tone="muted">
          {answer.why !== null
            ? `${t('meetings.openActions.focus.rulesHint')} ${t(mapOpenFocusWhyKey(answer.why))}`
            : t('meetings.openActions.focus.rulesHint')}
        </Body>
      ) : null}

      {answer.picks.length === 0 ? (
        <Body tone="muted">{t('meetings.openActions.focus.none')}</Body>
      ) : (
        <View style={{ gap: 8 }}>
          {answer.picks.map((pick, index) => {
            const pickTitle = sanitizeHermesDisplayLine(pick.title);
            const pickDueDate = formatOpenActionsDate(pick.whenDate, locale);
            const pickReason = sanitizeHermesDisplayLine(pick.reason);
            const pickMeetingTitle = sanitizeHermesDisplayLine(pick.meetingTitle);
            return (
              <View
                key={pick.id}
                style={[
                  styles.card,
                  {
                    padding: 12,
                    borderColor: palette.border,
                    backgroundColor: palette.background,
                    gap: 6,
                  },
                ]}
              >
                <View style={styles.actionsRow}>
                  {pick.overdue ? (
                    <Badge label={t('meetings.openActions.overdueBadge')} tone="danger" />
                  ) : null}
                  {!pick.assigned ? (
                    <Badge label={t('meetings.openActions.unassignedBadge')} tone="warn" />
                  ) : null}
                </View>
                <Text style={[styles.cardTitle, { color: palette.text }]}>
                  {`${index + 1}. ${pickTitle}`}
                </Text>
                {pickDueDate ? (
                  <Text style={[styles.meta, { color: pick.overdue ? palette.danger : palette.muted }]}>
                    {t('meetings.openActions.focus.dueDate', {
                      date: pickDueDate,
                    })}
                  </Text>
                ) : null}
                {pickReason ? (
                  <Text style={[styles.body, { color: palette.text }]}>{pickReason}</Text>
                ) : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={sanitizeHermesDisplayLine(
                    t('meetings.openActions.openMeeting', { title: pickMeetingTitle }),
                  )}
                  onPress={() => onOpenMeeting(pick.meetingId)}
                  style={{
                    minHeight: 48,
                    minWidth: 48,
                    justifyContent: 'center',
                    alignSelf: 'flex-start',
                    paddingVertical: 4,
                  }}
                >
                  <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
                    {pickMeetingTitle}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      )}

      {answer.more ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.more', { count: String(safeRows) })}
        </Text>
      ) : null}
      {skippedContacts > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.contactSkipped', { count: String(skippedContacts) })}
        </Text>
      ) : null}
      {safeDropped > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.dropped', { count: String(safeDropped) })}
        </Text>
      ) : null}
      <Text style={[styles.meta, { color: palette.muted }]}>
        {t('meetings.openActions.focus.private')}
      </Text>

      <View style={styles.actionsRow}>
        <SecondaryButton
          label={t('meetings.openActions.focus.close')}
          onPress={onClose}
        />
      </View>
    </View>
  );
}

export function OpenActionsView(props: OpenActionsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly = false,
    isActiveTab = true,
    sharePort,
    headerContent,
    onOpenMeeting,
    onAllCountChange,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const activeSharePort = useMemo<SharePort>(
    () =>
      sharePort ??
      createSharePort({
        openShareSheet: (content) => Share.share(content),
      }),
    [sharePort],
  );

  const [ownerScope, setOwnerScope] = useState<OpenActionOwnerScope>('all');
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedPartyId, setSelectedPartyId] = useState<string | null>(null);
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<OpenActionsGroupMode>('flat');

  const [actingItem, setActingItem] = useState<{
    id: string;
    mode: 'accept' | 'dismiss' | 'toggle-status';
  } | null>(null);
  const [acceptedIds, setAcceptedIds] = useState<Record<string, boolean>>({});
  const [acceptedTaskIds, setAcceptedTaskIds] = useState<Record<string, string>>({});
  const [optimisticStatuses, setOptimisticStatuses] = useState<OptimisticTaskStatusMap>({});
  const [retainedCompletedRows, setRetainedCompletedRows] = useState<RetainedCompletedRowsMap>({});
  const [cachedChecklist, setCachedChecklist] = useState<CachedTodayChecklistSnapshot | null>(null);
  const [dismissedIds, setDismissedIds] = useState<Record<string, boolean>>({});
  const [itemFeedback, setItemFeedback] = useState<Record<string, { tone: 'info' | 'danger'; text: string }>>({});
  const [bannerNotice, setBannerNotice] = useState<{ tone: 'info' | 'danger'; text: string } | null>(null);

  const [focusBusy, setFocusBusy] = useState(false);
  const [focusAnswer, setFocusAnswer] = useState<OpenFocusAnswer | null>(null);
  const [focusError, setFocusError] = useState<string | null>(null);
  const [sharingChecklist, setSharingChecklist] = useState(false);
  const [revokedReason, setRevokedReason] = useState<'module-disabled' | 'auth' | null>(null);
  // Session state is not reactive: re-render on session updates so `sessionBound` and `actionsQuery.enabled`
  // stay synchronized when user binding completes after initial mount or gets revoked (#10526).
  const [, setSessionTick] = useState(0);

  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}`;
  const mountedRef = useRef(true);
  const actingItemRef = useRef<string | null>(null);
  const actingSeqRef = useRef(0);
  const confirmedDroppedRef = useRef<ReadonlySet<string>>(new Set());
  const lastToggleAtMsRef = useRef(0);
  const activeFilterKey = `${ownerScope}:${overdueOnly ? '1' : '0'}:${debouncedQuery}:${selectedPartyId ?? ''}:${selectedDealId ?? ''}:${selectedProjectId ?? ''}`;
  const activeFilterKeyRef = useRef(activeFilterKey);
  activeFilterKeyRef.current = activeFilterKey;
  const focusSeqRef = useRef(0);
  const focusBusyRef = useRef(false);
  const shareSeqRef = useRef(0);
  const sharingChecklistRef = useRef(false);
  const dismissAlertOpenRef = useRef(false);
  const dismissAlertSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadMoreSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
  const qcRef = useRef(qc);
  const onAllCountChangeRef = useRef(onAllCountChange);
  const prevScopeRef = useRef({
    scope: currentScope,
    serverUrl,
    orgSlug,
    userId: userId ?? '',
  });
  const revokedKeyRef = useRef<string | null>(null);
  const debouncerRef = useRef(createMeetingSearchDebouncer(MEETING_SEARCH_DEBOUNCE_MS));

  const resetFocusState = useCallback(() => {
    focusSeqRef.current += 1;
    focusBusyRef.current = false;
    setFocusBusy(false);
    setFocusAnswer(null);
    setFocusError(null);
  }, []);

  const wipeViewLocalState = useCallback(() => {
    debouncerRef.current.cancel();
    actingSeqRef.current += 1;
    actingItemRef.current = null;
    focusSeqRef.current += 1;
    focusBusyRef.current = false;
    shareSeqRef.current += 1;
    sharingChecklistRef.current = false;
    dismissAlertSeqRef.current += 1;
    dismissAlertOpenRef.current = false;
    refreshSeqRef.current += 1;
    refreshingRef.current = false;
    loadMoreSeqRef.current += 1;
    loadingMoreRef.current = false;
    setOwnerScope('all');
    setOverdueOnly(false);
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedPartyId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
    setGroupBy('flat');
    setActingItem(null);
    setAcceptedIds((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setAcceptedTaskIds((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setOptimisticStatuses((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setRetainedCompletedRows((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    confirmedDroppedRef.current = new Set();
    setDismissedIds((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setItemFeedback((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setBannerNotice(null);
    setFocusBusy(false);
    setFocusAnswer(null);
    setFocusError(null);
    setSharingChecklist(false);
  }, []);

  useEffect(() => {
    qcRef.current = qc;
    onAllCountChangeRef.current = onAllCountChange;
  }, [qc, onAllCountChange]);

  useEffect(() => {
    mountedRef.current = true;
    const debouncer = debouncerRef.current;
    return () => {
      mountedRef.current = false;
      debouncer.cancel();
      actingSeqRef.current += 1;
      actingItemRef.current = null;
      focusSeqRef.current += 1;
      focusBusyRef.current = false;
      shareSeqRef.current += 1;
      sharingChecklistRef.current = false;
      dismissAlertSeqRef.current += 1;
      dismissAlertOpenRef.current = false;
      refreshSeqRef.current += 1;
      refreshingRef.current = false;
      loadMoreSeqRef.current += 1;
      loadingMoreRef.current = false;
    };
  }, []);

  useEffect(() => {
    const prev = prevScopeRef.current;
    const scopeChanged =
      prev.scope !== currentScope ||
      prev.serverUrl !== serverUrl ||
      prev.orgSlug !== orgSlug ||
      prev.userId !== (userId ?? '');
    if (scopeChanged) {
      purgeOpenActionsScopeQueries(qcRef.current, {
        serverUrl: prev.serverUrl,
        orgSlug: prev.orgSlug,
      });
      onAllCountChangeRef.current?.(null);
      prevScopeRef.current = {
        scope: currentScope,
        serverUrl,
        orgSlug,
        userId: userId ?? '',
      };
    }
    scopeRef.current = currentScope;
    revokedKeyRef.current = null;
    setRevokedReason(null);
    setCachedChecklist(null);
    wipeViewLocalState();

    let cancelled = false;
    const checklistCache = getRegisteredTodayChecklistCache();
    if (checklistCache && userId && role !== 'viewer') {
      const checklistStartEpoch = checklistCache.epoch();
      void checklistCache
        .load(serverUrl, orgSlug, userId)
        .then((snap) => {
          if (
            !cancelled &&
            mountedRef.current &&
            scopeRef.current === currentScope &&
            checklistCache.epoch() === checklistStartEpoch
          ) {
            setCachedChecklist(snap);
          }
        })
        .catch(() => {
          if (!cancelled && mountedRef.current && scopeRef.current === currentScope) {
            setCachedChecklist(null);
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [currentScope, serverUrl, orgSlug, userId, role, wipeViewLocalState]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!mountedRef.current) return;
      setSessionTick((n) => n + 1);
      revokedKeyRef.current = null;
      setRevokedReason(null);
      const nextState = session.state();
      const nextBoundUser = session.boundUserId();
      const sameTenantActive =
        nextState.status === 'active' &&
        nextState.serverUrl === serverUrl &&
        nextState.orgSlug === orgSlug &&
        isOpenActionsBoundUser(nextBoundUser, userId);
      const stillValid = isOpenActionsSessionBound({
        sessionState: nextState,
        boundUserId: nextBoundUser,
        serverUrl,
        orgSlug,
        userId,
      });
      if (!sameTenantActive) {
        setCachedChecklist(null);
      }
      if (!stillValid) {
        wipeViewLocalState();
        purgeOpenActionsScopeQueries(qcRef.current, { serverUrl, orgSlug });
        onAllCountChangeRef.current?.(null);
      }
    });
  }, [serverUrl, orgSlug, userId, wipeViewLocalState]);

  // Clear stale on-demand focus picks and retained completed rows whenever query filters change so neither outlives its filter scope.
  useEffect(() => {
    resetFocusState();
    setRetainedCompletedRows((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    confirmedDroppedRef.current = new Set();
  }, [ownerScope, overdueOnly, debouncedQuery, selectedPartyId, selectedDealId, selectedProjectId, resetFocusState]);

  function isActiveBoundSession(): boolean {
    return isOpenActionsSessionBound({
      sessionState: session.state(),
      boundUserId: session.boundUserId(),
      serverUrl,
      orgSlug,
      userId,
    });
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isActiveBoundSession();
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return mountedRef.current && scopeRef.current === activeScope && isSameTenantSessionEpoch(startEpoch);
  }

  function reportFencedKernelError(activeScope: string, startEpoch: number, err: unknown): void {
    if (
      !shouldReportOpenActionsKernelError({
        mounted: mountedRef.current,
        currentEpoch: meetingsCache.epoch(),
        startEpoch,
        currentScope: scopeRef.current,
        activeScope,
        sessionState: session.state(),
        boundUserId: session.boundUserId(),
        serverUrl,
        orgSlug,
        userId,
      })
    ) {
      return;
    }
    void session.reportKernelError(err);
  }

  function clearRevokedScopeCacheAndQueries(): void {
    void Promise.resolve(meetingsCache.clearScope({ serverUrl, orgSlug, userId })).catch(() => undefined);
    void Promise.resolve(
      getRegisteredTodayChecklistCache()?.clearScope({ serverUrl, orgSlug, userId }),
    ).catch(() => undefined);
    setCachedChecklist(null);
    purgeOpenActionsScopeQueries(qc, { serverUrl, orgSlug });
    onAllCountChangeRef.current?.(null);
  }

  const sessionBound = isActiveBoundSession();

  const openActionsQueryKey = useMemo(
    () =>
      [
        'meetings',
        'open-actions',
        serverUrl,
        orgSlug,
        userId ?? '',
        ownerScope,
        overdueOnly ? 'overdue' : 'all-due',
        debouncedQuery,
        selectedPartyId ?? '',
        selectedDealId ?? '',
        selectedProjectId ?? '',
      ] as const,
    [
      serverUrl,
      orgSlug,
      userId,
      ownerScope,
      overdueOnly,
      debouncedQuery,
      selectedPartyId,
      selectedDealId,
      selectedProjectId,
    ],
  );

  // `meetings.actionItems.openList` is an audited read across readable meetings; keep refetchOnWindowFocus off.
  const actionsQuery = useInfiniteQuery<
    LoadedOpenActionItems,
    QueryReasonError,
    InfiniteData<LoadedOpenActionItems>,
    typeof openActionsQueryKey,
    number
  >({
    queryKey: openActionsQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const checklistCache = getRegisteredTodayChecklistCache();
      const checklistStartEpoch = checklistCache?.epoch();
      const activeScope = currentScope;
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        throw createStaleSessionError();
      }
      const outcome = await loadOpenActionItems(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportFencedKernelError(activeScope, startEpoch, err),
        },
        {
          role,
          ownerScope,
          overdueOnly,
          partyId: selectedPartyId,
          dealId: selectedDealId,
          projectId: selectedProjectId,
          q: debouncedQuery,
          limit: OPEN_ACTIONS_PAGE_LIMIT,
          offset: pageParam,
          includeChart: pageParam === 0,
        },
      );

      if (signal.aborted || !isSameTenantEpoch(activeScope, startEpoch)) {
        throw createStaleSessionError();
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: clampOpenActionsRetryAfterSeconds(outcome.retryAfterSeconds),
        });
      }

      const isUnfilteredFirstPage =
        pageParam === 0 &&
        ownerScope === 'all' &&
        !overdueOnly &&
        debouncedQuery === '' &&
        selectedPartyId === null &&
        selectedDealId === null &&
        selectedProjectId === null;
      if (isUnfilteredFirstPage && checklistCache && userId) {
        void checklistCache
          .upsertOpenActions({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            rows: outcome.value.result.rows,
            totalOpen: outcome.value.result.totalOpen,
            overdueCount: outcome.value.result.overdueCount,
            ...(checklistStartEpoch !== undefined ? { expectedEpoch: checklistStartEpoch } : {}),
            signal,
            isSessionStillActive: () => isActiveBoundSession(),
          })
          .then((saved) => {
            if (
              saved &&
              isSameTenantEpoch(activeScope, startEpoch) &&
              (checklistStartEpoch === undefined || checklistCache.epoch() === checklistStartEpoch)
            ) {
              setCachedChecklist(saved);
            }
          })
          .catch(() => undefined);
      }

      return outcome.value;
    },
    getNextPageParam: (lastPage, allPages) => {
      const currentOffset = allPages
        .slice(0, -1)
        .reduce((sum, page) => sum + page.result.rows.length, 0);
      return nextOpenActionsOffset(currentOffset, lastPage.result);
    },
    enabled:
      revokedReason === null &&
      isOpenActionsQueryEnabled({
        isReadOnly,
        isActiveTab,
        role,
        sessionBound,
      }),
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = actionsQuery.error;
    if (err && !isStaleOpenActionsSessionError(err) && isOpenActionsRevocationReason(err.reason)) {
      const key = `${currentScope}:${err.reason}`;
      if (revokedKeyRef.current !== key) {
        revokedKeyRef.current = key;
        setRevokedReason(err.reason);
        setCachedChecklist(null);
        wipeViewLocalState();
        void Promise.resolve(meetingsCache.clearScope({ serverUrl, orgSlug, userId })).catch(() => undefined);
        void Promise.resolve(
          getRegisteredTodayChecklistCache()?.clearScope({ serverUrl, orgSlug, userId }),
        ).catch(() => undefined);
        clearRevokedMeetingsQueries(qc, {
          serverUrl,
          orgSlug,
          preserveQueryKey: openActionsQueryKey,
        });
        onScopeRevoked?.(err.reason);
      }
    } else if (!err && revokedReason === null) {
      revokedKeyRef.current = null;
    }
  }, [
    actionsQuery.error,
    currentScope,
    revokedReason,
    serverUrl,
    orgSlug,
    userId,
    qc,
    openActionsQueryKey,
    onScopeRevoked,
    wipeViewLocalState,
  ]);

  const isStaleQueryError =
    actionsQuery.isError && isStaleOpenActionsSessionError(actionsQuery.error);
  const hasDisplayableQueryError = actionsQuery.isError && !isStaleQueryError;
  const errorReason = hasDisplayableQueryError ? (actionsQuery.error?.reason ?? null) : null;
  const queryRetryAfter = hasDisplayableQueryError
    ? clampOpenActionsRetryAfterSeconds(actionsQuery.error?.retryAfterSeconds)
    : null;
  const isViewer = role === 'viewer' || errorReason === 'viewer';
  const isModuleDisabled = errorReason === 'module-disabled' || revokedReason === 'module-disabled';
  const isForbidden = errorReason === 'auth' || revokedReason === 'auth';
  const isOffline = isReadOnly || errorReason === 'offline';

  const firstPageResult = actionsQuery.data?.pages[0]?.result ?? null;
  const chartPositions = actionsQuery.data?.pages[0]?.chartPositions ?? [];
  const partyOptions = firstPageResult?.partyOptions ?? [];
  const dealOptions = firstPageResult?.dealOptions ?? [];
  const projectOptions = firstPageResult?.projectOptions ?? [];

  const filterState = useMemo(
    () => ({
      ownerScope,
      overdueOnly,
      q: debouncedQuery,
      partyId: selectedPartyId,
      dealId: selectedDealId,
      projectId: selectedProjectId,
      groupBy,
    }),
    [
      ownerScope,
      overdueOnly,
      debouncedQuery,
      selectedPartyId,
      selectedDealId,
      selectedProjectId,
      groupBy,
    ],
  );
  const hasQueryFilters = hasActiveOpenActionsQueryFilters(filterState);
  const hasAnyFiltersOrGrouping = hasActiveOpenActionsFilters(filterState);
  const wordsCount = useMemo(() => countOpenActionsSearchWords(rawQuery), [rawQuery]);

  useEffect(() => {
    if (role === 'viewer' || !sessionBound || revokedReason !== null) {
      onAllCountChange?.(null);
      return;
    }
    if (actionsQuery.isError) {
      if (isStaleOpenActionsSessionError(actionsQuery.error)) {
        return;
      }
      const reason = actionsQuery.error?.reason;
      if (reason === 'module-disabled' || reason === 'auth' || reason === 'viewer') {
        onAllCountChange?.(null);
      }
      return;
    }
    if (hasQueryFilters) return;
    if (firstPageResult) {
      onAllCountChange?.(clampOpenActionsCount(firstPageResult.totalOpen));
    }
  }, [
    role,
    sessionBound,
    revokedReason,
    hasQueryFilters,
    actionsQuery.isError,
    actionsQuery.error,
    firstPageResult,
    onAllCountChange,
  ]);

  function formatOutcomeError(outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null }): string {
    const retryAfter = clampOpenActionsRetryAfterSeconds(outcome.retryAfterSeconds);
    return outcome.reason === 'rate-limited' && retryAfter !== null
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(retryAfter) })
      : t(safeMeetingErrorKey(outcome.reason));
  }

  async function invalidateRowQueries(targetMeetingId: string) {
    const queryScope = buildOpenActionsQueryScope({ serverUrl, orgSlug, userId });
    if (!queryScope) return;
    await Promise.all([
      qc.invalidateQueries({ queryKey: queryScope.openActionsPrefix }),
      qc.invalidateQueries({
        queryKey: queryScope.detailKey(targetMeetingId),
        exact: true,
      }),
      qc.invalidateQueries({ queryKey: queryScope.prepPrefix }),
      qc.invalidateQueries({ queryKey: queryScope.digestPrefix }),
    ]);
  }

  async function handleAcceptRow(row: OpenActionItemRow, positionId: string | null) {
    if (
      !mountedRef.current ||
      actingItemRef.current !== null ||
      isReadOnly ||
      isModuleDisabled ||
      isForbidden ||
      role === 'viewer'
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++actingSeqRef.current;
    actingItemRef.current = row.id;
    setActingItem({ id: row.id, mode: 'accept' });
    setBannerNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    try {
      const outcome = await acceptOpenActionItem(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportFencedKernelError(activeScope, startEpoch, err),
        },
        {
          row,
          role,
          confirmed: true,
          positionId,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (isOpenActionsRevocationReason(outcome.reason)) {
          revokedKeyRef.current = `${activeScope}:${outcome.reason}`;
          setRevokedReason(outcome.reason);
          wipeViewLocalState();
          clearRevokedScopeCacheAndQueries();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (isSameTenantEpoch(activeScope, startEpoch)) {
          setItemFeedback((prev) => ({
            ...prev,
            [row.id]: { tone: 'danger', text: formatOutcomeError(outcome) },
          }));
        }
        if (
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'stale'
        ) {
          const queryScope = buildOpenActionsQueryScope({ serverUrl, orgSlug, userId });
          if (queryScope) {
            await qc.invalidateQueries({ queryKey: queryScope.openActionsPrefix });
          }
        }
        return;
      }

      if (isSameTenantEpoch(activeScope, startEpoch)) {
        resetFocusState();
        setAcceptedIds((prev) => ({ ...prev, [row.id]: true }));
        setAcceptedTaskIds((prev) => ({ ...prev, [row.id]: outcome.value.taskId }));
        setItemFeedback((prev) => ({
          ...prev,
          [row.id]: { tone: 'info', text: t('meetings.detail.acceptedSuccess') },
        }));
      }

      if (userId) {
        void meetingsCache
          .markActionItemAccepted({
            serverUrl,
            orgSlug,
            userId,
            savedAt: Date.now(),
            meetingId: row.meetingId,
            itemId: row.id,
            taskId: outcome.value.taskId,
            expectedEpoch: startEpoch,
          })
          .catch(() => undefined);
      }

      await invalidateRowQueries(row.meetingId);
    } finally {
      if (actingSeqRef.current === seq && actingItemRef.current === row.id) {
        actingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setActingItem(null);
        }
      }
    }
  }

  async function handleToggleTaskStatus(
    row: OpenActionItemRow,
    nextStatus: MobileActionTaskToggleStatus,
  ) {
    const isAcceptedRow = row.assigned || Boolean(acceptedIds[row.id]);
    if (
      !mountedRef.current ||
      actingItemRef.current !== null ||
      isReadOnly ||
      isOffline ||
      isModuleDisabled ||
      isForbidden ||
      role === 'viewer' ||
      !isAcceptedRow ||
      row.taskHidden === true
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++actingSeqRef.current;
    const filterKeyAtStart = activeFilterKeyRef.current;
    actingItemRef.current = row.id;
    setActingItem({ id: row.id, mode: 'toggle-status' });
    setBannerNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    const previousOptimistic = Object.hasOwn(optimisticStatuses, row.id)
      ? optimisticStatuses[row.id]
      : undefined;
    setOptimisticStatuses((prev) => nextOptimisticTaskStatusMap(prev, row.id, nextStatus));

    const localTaskId = acceptedTaskIds[row.id];
    const rowWithTaskId: OpenActionItemRow & { taskId?: string | null } = localTaskId
      ? { ...row, assigned: true, taskId: localTaskId }
      : isAcceptedRow && !row.assigned
        ? { ...row, assigned: true }
        : row;
    const checklistCopy = getTodayChecklistCopy(locale);

    try {
      const outcome = await toggleMobileActionTaskStatus({
        client,
        isOffline: isReadOnly || isOffline,
        role,
        row: rowWithTaskId,
        nextStatus,
        isStillValid: () =>
          actingSeqRef.current === seq &&
          isSameTenantSessionEpoch(startEpoch) &&
          scopeRef.current === activeScope,
        onKernelError: (err) => reportFencedKernelError(activeScope, startEpoch, err),
      });

      if (!isSameTenantSessionEpoch(startEpoch) || scopeRef.current !== activeScope) {
        return;
      }

      if (!outcome.ok) {
        if (!mountedRef.current) {
          return;
        }
        setOptimisticStatuses((prev) =>
          revertOptimisticTaskStatusMap(prev, row.id, previousOptimistic),
        );
        if (outcome.reason === 'auth' || outcome.reason === 'module-disabled') {
          revokedKeyRef.current = `${activeScope}:${outcome.reason}`;
          setRevokedReason(outcome.reason);
          wipeViewLocalState();
          clearRevokedScopeCacheAndQueries();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        const retryAfter = clampOpenActionsRetryAfterSeconds(outcome.retryAfterSeconds);
        const errorText =
          outcome.reason === 'rate-limited' && retryAfter !== null
            ? t('meetings.detail.error.rateLimitedWait', { seconds: String(retryAfter) })
            : outcome.reason === 'task-not-found'
              ? checklistCopy.taskNotFoundError
              : outcome.reason === 'task-hidden'
                ? checklistCopy.taskHiddenError
                : outcome.reason === 'offline'
                  ? checklistCopy.offlineMutationHint
                  : outcome.reason === 'viewer'
                    ? checklistCopy.viewerMutationHint
                    : outcome.reason === 'kernel-step-up' || outcome.reason === 'rate-limited'
                      ? t(safeMeetingErrorKey(outcome.reason))
                      : checklistCopy.updateFailedError;
        setItemFeedback((prev) => ({
          ...prev,
          [row.id]: { tone: 'danger', text: errorText },
        }));
        return;
      }

      if (nextStatus === 'done') {
        const checklistCache = getRegisteredTodayChecklistCache();
        if (checklistCache && userId) {
          const checklistEpoch = checklistCache.epoch();
          void checklistCache
            .removeOpenAction({
              serverUrl,
              orgSlug,
              userId,
              itemId: row.id,
              savedAt: Date.now(),
              expectedEpoch: checklistEpoch,
              isSessionStillActive: () => isActiveBoundSession(),
            })
            .then((saved) => {
              if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
                setCachedChecklist(saved);
              }
            })
            .catch(() => undefined);
        }
      }

      if (mountedRef.current) {
        resetFocusState();
        setOptimisticStatuses((prev) => nextOptimisticTaskStatusMap(prev, row.id, nextStatus));
        setAcceptedTaskIds((prev) => ({ ...prev, [row.id]: outcome.taskId }));
        lastToggleAtMsRef.current = Date.now();
        const nextDropped = new Set(confirmedDroppedRef.current);
        nextDropped.delete(row.id);
        confirmedDroppedRef.current = nextDropped;
        if (nextStatus === 'done' && activeFilterKeyRef.current === filterKeyAtStart) {
          setRetainedCompletedRows((prev) => ({
            ...prev,
            [row.id]: { ...rowWithTaskId, assigned: true, taskId: outcome.taskId },
          }));
        }
        setItemFeedback((prev) => ({
          ...prev,
          [row.id]: {
            tone: 'info',
            text:
              nextStatus === 'done'
                ? checklistCopy.completedFeedback
                : checklistCopy.reopenedFeedback,
          },
        }));
      }

      void invalidateRowQueries(row.meetingId);
      if (userId) {
        void qc.invalidateQueries({ queryKey: ['meetings', 'today', serverUrl, orgSlug, userId] });
      }
    } finally {
      if (actingSeqRef.current === seq && actingItemRef.current === row.id) {
        actingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setActingItem(null);
        }
      }
    }
  }

  async function handleExecuteDismiss(row: OpenActionItemRow) {
    if (
      !mountedRef.current ||
      actingItemRef.current !== null ||
      isReadOnly ||
      isModuleDisabled ||
      isForbidden ||
      !canDismissOpenAction(row, role)
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++actingSeqRef.current;
    actingItemRef.current = row.id;
    setActingItem({ id: row.id, mode: 'dismiss' });
    setBannerNotice(null);
    setItemFeedback((prev) => {
      const next = { ...prev };
      delete next[row.id];
      return next;
    });

    try {
      const outcome = await dismissMeetingActionItem(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => reportFencedKernelError(activeScope, startEpoch, err),
        },
        {
          row,
          role,
          confirmed: true,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (isOpenActionsRevocationReason(outcome.reason)) {
          revokedKeyRef.current = `${activeScope}:${outcome.reason}`;
          setRevokedReason(outcome.reason);
          wipeViewLocalState();
          clearRevokedScopeCacheAndQueries();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (isSameTenantEpoch(activeScope, startEpoch)) {
          setItemFeedback((prev) => ({
            ...prev,
            [row.id]: { tone: 'danger', text: formatOutcomeError(outcome) },
          }));
        }
        if (
          outcome.reason === 'already-dismissed' ||
          outcome.reason === 'already-accepted' ||
          outcome.reason === 'stale'
        ) {
          const queryScope = buildOpenActionsQueryScope({ serverUrl, orgSlug, userId });
          if (queryScope) {
            await qc.invalidateQueries({ queryKey: queryScope.openActionsPrefix });
          }
        }
        return;
      }

      if (isSameTenantEpoch(activeScope, startEpoch)) {
        resetFocusState();
        setDismissedIds((prev) => ({ ...prev, [row.id]: true }));
        setBannerNotice({ tone: 'info', text: t('meetings.openActions.dismissedSuccess') });
        const checklistCache = getRegisteredTodayChecklistCache();
        if (checklistCache && userId) {
          const checklistEpoch = checklistCache.epoch();
          void checklistCache
            .removeOpenAction({
              serverUrl,
              orgSlug,
              userId,
              itemId: row.id,
              savedAt: Date.now(),
              expectedEpoch: checklistEpoch,
              isSessionStillActive: () => isActiveBoundSession(),
            })
            .then((saved) => {
              if (saved && isSameTenantEpoch(activeScope, startEpoch)) {
                setCachedChecklist(saved);
              }
            })
            .catch(() => undefined);
        }
      }

      await invalidateRowQueries(row.meetingId);
    } finally {
      if (actingSeqRef.current === seq && actingItemRef.current === row.id) {
        actingItemRef.current = null;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setActingItem(null);
        }
      }
    }
  }

  function handleConfirmDismiss(row: OpenActionItemRow) {
    if (
      !mountedRef.current ||
      isReadOnly ||
      isModuleDisabled ||
      isForbidden ||
      !canDismissOpenAction(row, role) ||
      actingItemRef.current !== null ||
      dismissAlertOpenRef.current
    ) {
      return;
    }
    const targetScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    dismissAlertOpenRef.current = true;
    const alertSeq = ++dismissAlertSeqRef.current;
    let handled = false;
    const releaseAlertGuard = () => {
      if (dismissAlertSeqRef.current === alertSeq) {
        dismissAlertOpenRef.current = false;
      }
    };
    try {
      const safeTitle = sanitizeHermesDisplayLine(row.title);
      Alert.alert(
        t('meetings.openActions.dismissConfirmTitle'),
        t('meetings.openActions.dismissConfirmBody', { title: safeTitle }),
        [
          {
            text: t('meetings.openActions.dismissCancel'),
            style: 'cancel',
            onPress: () => {
              handled = true;
              releaseAlertGuard();
            },
          },
          {
            text: t('meetings.openActions.dismissConfirmAction'),
            style: 'destructive',
            onPress: () => {
              if (handled) return;
              handled = true;
              const stillCurrentAlert = dismissAlertSeqRef.current === alertSeq;
              releaseAlertGuard();
              if (!stillCurrentAlert || !isSameTenantEpoch(targetScope, startEpoch)) {
                return;
              }
              void handleExecuteDismiss(row);
            },
          },
        ],
        {
          cancelable: true,
          onDismiss: () => {
            handled = true;
            releaseAlertGuard();
          },
        },
      );
    } catch {
      releaseAlertGuard();
    }
  }

  const checklistCopy = useMemo(() => getTodayChecklistCopy(locale), [locale]);
  const currentSessionState = session.state();
  const isSameTenantActiveForOfflineCache =
    currentSessionState.status === 'active' &&
    currentSessionState.serverUrl === serverUrl &&
    currentSessionState.orgSlug === orgSlug &&
    isOpenActionsBoundUser(session.boundUserId(), userId);
  const hasOfflineCachedChecklist =
    isOffline &&
    !isViewer &&
    !isModuleDisabled &&
    !isForbidden &&
    isSameTenantActiveForOfflineCache &&
    cachedChecklist !== null &&
    cachedChecklist.openActions.length > 0;

  const mergedRows = useMemo(
    () =>
      actionsQuery.data
        ? mergeOpenActionPages(actionsQuery.data.pages.map((p) => p.result.rows))
        : [],
    [actionsQuery.data],
  );
  useEffect(() => {
    if (!actionsQuery.data || actionsQuery.isFetching) return;
    if (actionsQuery.dataUpdatedAt < lastToggleAtMsRef.current) return;
    const reconciled = reconcileOptimisticCompletedAfterFetch({
      optimisticMap: optimisticStatuses,
      retainedMap: retainedCompletedRows,
      confirmedDroppedIds: confirmedDroppedRef.current,
      fetchedRows: mergedRows,
    });
    if (!reconciled.changed) return;
    confirmedDroppedRef.current = reconciled.confirmedDroppedIds;
    if (reconciled.optimisticMap !== optimisticStatuses) {
      setOptimisticStatuses(reconciled.optimisticMap);
    }
    if (reconciled.retainedMap !== retainedCompletedRows) {
      setRetainedCompletedRows(reconciled.retainedMap);
    }
  }, [
    actionsQuery.data,
    actionsQuery.dataUpdatedAt,
    actionsQuery.isFetching,
    mergedRows,
    optimisticStatuses,
    retainedCompletedRows,
  ]);
  const offlineFilteredRows = useMemo(() => {
    if (!hasOfflineCachedChecklist || !cachedChecklist) return [];
    const queryLower = debouncedQuery.trim().toLowerCase();
    return cachedChecklist.openActions.filter((row) => {
      if (dismissedIds[row.id]) return false;
      if (ownerScope === 'mine' && !isActionRowMine(row, userId)) return false;
      if (ownerScope === 'unassigned' && (row.assigned || row.whoUserId !== null)) return false;
      if (overdueOnly && !row.overdue) return false;
      if (
        selectedPartyId &&
        !row.links.some((link) => link.kind === 'party' && link.id === selectedPartyId)
      ) {
        return false;
      }
      if (
        selectedDealId &&
        !row.links.some((link) => link.kind === 'deal' && link.id === selectedDealId)
      ) {
        return false;
      }
      if (
        selectedProjectId &&
        !row.links.some((link) => link.kind === 'project' && link.id === selectedProjectId)
      ) {
        return false;
      }
      if (queryLower.length > 0) {
        const haystack = `${row.title} ${row.who} ${row.meetingTitle}`.toLowerCase();
        if (!haystack.includes(queryLower)) return false;
      }
      return true;
    });
  }, [
    hasOfflineCachedChecklist,
    cachedChecklist,
    dismissedIds,
    ownerScope,
    overdueOnly,
    selectedPartyId,
    selectedDealId,
    selectedProjectId,
    debouncedQuery,
    userId,
  ]);

  const visibleRows = useMemo(
    () =>
      hasOfflineCachedChecklist
        ? offlineFilteredRows
        : mergeRetainedCompletedRows(mergedRows, retainedCompletedRows, optimisticStatuses).filter(
            (row) => !dismissedIds[row.id],
          ),
    [
      hasOfflineCachedChecklist,
      offlineFilteredRows,
      mergedRows,
      retainedCompletedRows,
      optimisticStatuses,
      dismissedIds,
    ],
  );
  const shareableOpenRows = useMemo(
    () => visibleRows.filter((row) => !isActionRowOptimisticallyDone(row, optimisticStatuses)),
    [visibleRows, optimisticStatuses],
  );
  const blockedList =
    isViewer ||
    isModuleDisabled ||
    isForbidden ||
    (isOffline && !hasOfflineCachedChecklist) ||
    (!isOffline && !sessionBound);

  const liveOverdueBadgeCount = useMemo(() => {
    if (hasOfflineCachedChecklist && cachedChecklist) {
      return cachedChecklist.openActions.filter((r) => r.overdue).length;
    }
    if (!firstPageResult) return 0;
    return computeLiveOpenActionsOverdueCount({
      serverOverdueCount: clampOpenActionsCount(firstPageResult.overdueCount),
      fetchedRows: mergedRows,
      dismissedIds,
      optimisticMap: optimisticStatuses,
    });
  }, [hasOfflineCachedChecklist, cachedChecklist, firstPageResult, mergedRows, dismissedIds, optimisticStatuses]);

  const unassignedGroupLabel = t('meetings.openActions.unassignedGroupLabel');
  const listEntries = useMemo<OpenActionsListEntry[]>(
    () =>
      blockedList
        ? []
        : buildOpenActionsFlatListItems(visibleRows, groupBy, locale, unassignedGroupLabel),
    [blockedList, visibleRows, groupBy, locale, unassignedGroupLabel],
  );

  const handleQueryChange = useCallback((next: string) => {
    const activeScope = scopeRef.current;
    const startEpoch = meetingsCache.epoch();
    setRawQuery(next);
    debouncerRef.current.schedule(next, (value) => {
      if (
        !shouldCommitOpenActionsDebouncedQuery({
          mounted: mountedRef.current,
          currentScope: scopeRef.current,
          activeScope,
          currentEpoch: meetingsCache.epoch(),
          startEpoch,
        })
      ) {
        return;
      }
      setDebouncedQuery(normalizeOpenActionsSearchQuery(value));
    });
  }, []);

  const handleClearQuery = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
  }, []);

  const handleResetFilters = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setOwnerScope('all');
    setOverdueOnly(false);
    setSelectedPartyId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
    setGroupBy('flat');
    setBannerNotice(null);
    resetFocusState();
  }, [resetFocusState]);

  function handleChangeScope(nextScope: OpenActionOwnerScope) {
    if (ownerScope === nextScope) return;
    setBannerNotice(null);
    setOwnerScope(nextScope);
  }

  function handleRefresh() {
    if (
      !mountedRef.current ||
      isViewer ||
      isReadOnly ||
      isModuleDisabled ||
      isForbidden ||
      !isActiveBoundSession() ||
      actionsQuery.isFetching ||
      refreshingRef.current ||
      actingItemRef.current !== null
    ) {
      return;
    }
    const seq = ++refreshSeqRef.current;
    refreshingRef.current = true;
    setBannerNotice(null);
    confirmedDroppedRef.current = new Set();
    setOptimisticStatuses({});
    setRetainedCompletedRows({});
    try {
      void Promise.resolve(actionsQuery.refetch())
        .catch(() => undefined)
        .finally(() => {
          if (refreshSeqRef.current === seq) {
            refreshingRef.current = false;
          }
        });
    } catch {
      if (refreshSeqRef.current === seq) {
        refreshingRef.current = false;
      }
    }
  }

  function handleLoadMore() {
    if (
      !mountedRef.current ||
      blockedList ||
      !actionsQuery.hasNextPage ||
      actionsQuery.isFetchingNextPage ||
      loadingMoreRef.current ||
      !isActiveBoundSession()
    ) {
      return;
    }
    const seq = ++loadMoreSeqRef.current;
    loadingMoreRef.current = true;
    try {
      void Promise.resolve(actionsQuery.fetchNextPage())
        .catch(() => undefined)
        .finally(() => {
          if (loadMoreSeqRef.current === seq) {
            loadingMoreRef.current = false;
          }
        });
    } catch {
      if (loadMoreSeqRef.current === seq) {
        loadingMoreRef.current = false;
      }
    }
  }

  async function handleRunOpenFocus() {
    if (
      !mountedRef.current ||
      isOffline ||
      isViewer ||
      isModuleDisabled ||
      isForbidden ||
      actingItemRef.current !== null ||
      focusBusyRef.current ||
      focusBusy
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const seq = ++focusSeqRef.current;
    focusBusyRef.current = true;
    setFocusBusy(true);
    setFocusAnswer(null);
    setFocusError(null);

    try {
      const outcome = await pickOpenActionsFocus(
        {
          client,
          isOffline,
          onKernelError: (err) => reportFencedKernelError(activeScope, startEpoch, err),
        },
        {
          role,
          ownerScope,
          overdueOnly,
          partyId: selectedPartyId,
          dealId: selectedDealId,
          projectId: selectedProjectId,
          q: debouncedQuery,
        },
      );

      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        return;
      }

      if (!outcome.ok) {
        if (isOpenActionsRevocationReason(outcome.reason)) {
          revokedKeyRef.current = `${activeScope}:${outcome.reason}`;
          setRevokedReason(outcome.reason);
          wipeViewLocalState();
          clearRevokedScopeCacheAndQueries();
          onScopeRevoked?.(outcome.reason);
          return;
        }
        if (isSameTenantEpoch(activeScope, startEpoch) && focusSeqRef.current === seq) {
          if (shouldClearOpenFocusAnswerOnFailure(outcome.reason)) {
            setFocusAnswer(null);
          }
          const retryAfter = clampOpenActionsRetryAfterSeconds(outcome.retryAfterSeconds);
          setFocusError(
            outcome.reason === 'rate-limited' && retryAfter !== null
              ? t('meetings.detail.error.rateLimitedWait', { seconds: String(retryAfter) })
              : outcome.reason === 'rate-limited' ||
                  outcome.reason === 'kernel-step-up' ||
                  outcome.reason === 'ai-budget' ||
                  outcome.reason === 'ai-stopped' ||
                  outcome.reason === 'vy-not-allowed' ||
                  outcome.reason === 'open-focus-off'
                ? t(safeMeetingErrorKey(outcome.reason))
                : t('meetings.openActions.focus.error'),
          );
        }
        return;
      }

      if (isSameTenantEpoch(activeScope, startEpoch) && focusSeqRef.current === seq) {
        setFocusAnswer(outcome.value);
      }
    } finally {
      if (focusSeqRef.current === seq) {
        focusBusyRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setFocusBusy(false);
        }
      }
    }
  }

  async function handleShareChecklist() {
    if (
      !mountedRef.current ||
      sharingChecklistRef.current ||
      sharingChecklist ||
      blockedList ||
      shareableOpenRows.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    const text = formatOpenActionsChecklistForShare({
      rows: shareableOpenRows,
      groupBy,
      locale,
    });
    if (!text) return;

    const activeScope = currentScope;
    const seq = ++shareSeqRef.current;
    sharingChecklistRef.current = true;
    setSharingChecklist(true);
    setBannerNotice(null);

    try {
      const outcome = await copyOrShareQuoteText(
        text,
        activeSharePort,
        t('meetings.openActions.shareTitle'),
      );
      if (!isSameTenantEpoch(activeScope, startEpoch) || shareSeqRef.current !== seq) {
        return;
      }
      if (outcome === 'copied') {
        setBannerNotice({ tone: 'info', text: t('meetings.openActions.shareCopied') });
      } else if (outcome === 'shared') {
        setBannerNotice({ tone: 'info', text: t('meetings.openActions.shareShared') });
      } else if (outcome === 'unavailable') {
        setBannerNotice({ tone: 'danger', text: t('meetings.openActions.shareUnavailable') });
      }
    } catch {
      if (isSameTenantEpoch(activeScope, startEpoch) && shareSeqRef.current === seq) {
        setBannerNotice({ tone: 'danger', text: t('meetings.openActions.shareUnavailable') });
      }
    } finally {
      if (shareSeqRef.current === seq) {
        sharingChecklistRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setSharingChecklist(false);
        }
      }
    }
  }

  const emptyMessage =
    hasQueryFilters &&
    (overdueOnly ||
      debouncedQuery.length > 0 ||
      selectedPartyId !== null ||
      selectedDealId !== null ||
      selectedProjectId !== null)
      ? t('meetings.openActions.emptyFiltered')
      : ownerScope === 'mine'
        ? t('meetings.openActions.emptyMine')
        : ownerScope === 'unassigned'
          ? t('meetings.openActions.emptyUnassigned')
          : t('meetings.openActions.emptyAll');

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={listEntries}
        keyExtractor={(entry) => entry.key}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={actionsQuery.isFetching && !actionsQuery.isPending && !actionsQuery.isFetchingNextPage}
            onRefresh={handleRefresh}
          />
        }
        ListHeaderComponent={
          <View style={{ gap: 12, marginBottom: 4 }}>
            {headerContent}

            {!isViewer && !isModuleDisabled && !isForbidden ? (
              <View style={{ gap: 10 }}>
                <Text style={[styles.meta, { color: palette.text, fontWeight: '600' }]}>
                  {t('meetings.openActions.filterLabel')}
                </Text>
                <View style={styles.actionsRow}>
                  <ChoiceChip
                    label={t('meetings.openActions.filter.all')}
                    selected={ownerScope === 'all'}
                    onPress={() => handleChangeScope('all')}
                  />
                  <ChoiceChip
                    label={t('meetings.openActions.filter.mine')}
                    selected={ownerScope === 'mine'}
                    onPress={() => handleChangeScope('mine')}
                  />
                  <ChoiceChip
                    label={t('meetings.openActions.filter.unassigned')}
                    selected={ownerScope === 'unassigned'}
                    onPress={() => handleChangeScope('unassigned')}
                  />
                  <ChoiceChip
                    label={
                      liveOverdueBadgeCount > 0
                        ? `${t('meetings.openActions.filter.overdueOnly')} (${liveOverdueBadgeCount})`
                        : t('meetings.openActions.filter.overdueOnly')
                    }
                    selected={overdueOnly}
                    onPress={() => {
                      setBannerNotice(null);
                      setOverdueOnly((prev) => !prev);
                    }}
                  />
                </View>

                <TextInput
                  accessibilityLabel={t('meetings.openActions.searchLabel')}
                  value={rawQuery}
                  onChangeText={handleQueryChange}
                  onSubmitEditing={() => debouncerRef.current.flush()}
                  maxLength={OPEN_ACTIONS_SEARCH_MAX}
                  placeholder={t('meetings.openActions.searchPlaceholder')}
                  placeholderTextColor={palette.muted}
                  autoCorrect={false}
                  returnKeyType="search"
                  style={[
                    styles.input,
                    {
                      borderColor: palette.border,
                      color: palette.text,
                      backgroundColor: palette.surface,
                    },
                  ]}
                />

                {wordsCount > OPEN_ACTIONS_WORDS_MAX ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.openActions.wordsMaxHint', { count: String(OPEN_ACTIONS_WORDS_MAX) })}
                  </Text>
                ) : null}

                {partyOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.openActions.filterPartyLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.openActions.filterEntityAll')}
                        selected={selectedPartyId === null}
                        onPress={() => setSelectedPartyId(null)}
                      />
                      {partyOptions.map((option) => {
                        const cleanName = sanitizeHermesDisplayLine(option.name);
                        if (cleanName.length === 0) return null;
                        return (
                          <ChoiceChip
                            key={option.id}
                            label={cleanName}
                            selected={selectedPartyId === option.id}
                            onPress={() =>
                              setSelectedPartyId((prev) => (prev === option.id ? null : option.id))
                            }
                          />
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {dealOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.openActions.filterDealLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.openActions.filterEntityAll')}
                        selected={selectedDealId === null}
                        onPress={() => setSelectedDealId(null)}
                      />
                      {dealOptions.map((option) => {
                        const cleanName = sanitizeHermesDisplayLine(option.name);
                        if (cleanName.length === 0) return null;
                        return (
                          <ChoiceChip
                            key={option.id}
                            label={cleanName}
                            selected={selectedDealId === option.id}
                            onPress={() =>
                              setSelectedDealId((prev) => (prev === option.id ? null : option.id))
                            }
                          />
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                {projectOptions.length > 0 ? (
                  <View style={{ gap: 6 }}>
                    <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                      {t('meetings.openActions.filterProjectLabel')}
                    </Text>
                    <View style={styles.actionsRow}>
                      <ChoiceChip
                        label={t('meetings.openActions.filterEntityAll')}
                        selected={selectedProjectId === null}
                        onPress={() => setSelectedProjectId(null)}
                      />
                      {projectOptions.map((option) => {
                        const cleanName = sanitizeHermesDisplayLine(option.name);
                        if (cleanName.length === 0) return null;
                        return (
                          <ChoiceChip
                            key={option.id}
                            label={cleanName}
                            selected={selectedProjectId === option.id}
                            onPress={() =>
                              setSelectedProjectId((prev) => (prev === option.id ? null : option.id))
                            }
                          />
                        );
                      })}
                    </View>
                  </View>
                ) : null}

                <View style={{ gap: 6 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.openActions.groupLabel')}
                  </Text>
                  <View style={styles.actionsRow}>
                    {OPEN_ACTIONS_GROUP_MODES.map((mode) => (
                      <ChoiceChip
                        key={mode}
                        label={t(`meetings.openActions.group.${mode}`)}
                        selected={groupBy === mode}
                        onPress={() => setGroupBy(mode)}
                      />
                    ))}
                  </View>
                </View>

                <View style={styles.actionsRow}>
                  {rawQuery.length > 0 ? (
                    <SecondaryButton
                      label={t('meetings.openActions.searchClear')}
                      onPress={handleClearQuery}
                    />
                  ) : null}
                  {hasAnyFiltersOrGrouping ? (
                    <SecondaryButton
                      label={t('meetings.openActions.resetFilters')}
                      onPress={handleResetFilters}
                    />
                  ) : null}
                  {!isOffline ? (
                    <SecondaryButton
                      label={t('meetings.refresh')}
                      busy={actionsQuery.isFetching && !actionsQuery.isPending}
                      disabled={actionsQuery.isFetching}
                      onPress={handleRefresh}
                    />
                  ) : null}
                </View>

                {!isOffline ? (
                  <View style={{ gap: 8 }}>
                    <View style={styles.actionsRow}>
                      <PrimaryButton
                        label={
                          focusBusy
                            ? t('meetings.openActions.focus.running')
                            : t('meetings.openActions.focus.button')
                        }
                        busy={focusBusy}
                        disabled={focusBusy || actingItem !== null}
                        onPress={() => void handleRunOpenFocus()}
                      />
                      {shareableOpenRows.length > 0 ? (
                        <SecondaryButton
                          label={t('meetings.openActions.shareButton')}
                          busy={sharingChecklist}
                          disabled={sharingChecklist}
                          onPress={() => void handleShareChecklist()}
                        />
                      ) : null}
                    </View>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.openActions.focus.hint')}
                    </Text>
                  </View>
                ) : null}

                {focusError ? (
                  <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
                    <Body tone="danger">{focusError}</Body>
                  </Banner>
                ) : null}

                {focusAnswer ? (
                  <OpenFocusPanel
                    answer={focusAnswer}
                    locale={locale}
                    onOpenMeeting={onOpenMeeting}
                    onClose={() => {
                      setFocusAnswer(null);
                      setFocusError(null);
                    }}
                  />
                ) : null}

                {firstPageResult && !blockedList && !hasDisplayableQueryError ? (
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t('meetings.openActions.totalCount', {
                        count: String(clampOpenActionsCount(firstPageResult.totalOpen)),
                      })}
                      tone="info"
                    />
                    {clampOpenActionsCount(firstPageResult.overdueCount) > 0 ? (
                      <Badge
                        label={t('meetings.openActions.overdueCount', {
                          count: String(clampOpenActionsCount(firstPageResult.overdueCount)),
                        })}
                        tone="warn"
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            {bannerNotice ? (
              <Banner
                tone={bannerNotice.tone}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                <Body tone={bannerNotice.tone === 'danger' ? 'danger' : 'normal'}>
                  {bannerNotice.text}
                </Body>
              </Banner>
            ) : null}

            {isViewer ? (
              <Banner tone="info" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="muted">{t('meetings.openActions.viewerReadOnly')}</Body>
              </Banner>
            ) : isModuleDisabled ? (
              <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
              </Banner>
            ) : isForbidden ? (
              <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="warning">{t('meetings.detail.error.forbidden')}</Body>
              </Banner>
            ) : isOffline ? (
              <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="warning">
                  {hasOfflineCachedChecklist
                    ? checklistCopy.offlineOpenActionsBanner
                    : t('meetings.openActions.offlineBanner')}
                </Body>
              </Banner>
            ) : hasDisplayableQueryError ? (
              <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Body tone="danger">
                  {errorReason === 'rate-limited' && queryRetryAfter !== null
                    ? t('meetings.detail.error.rateLimitedWait', {
                        seconds: String(queryRetryAfter),
                      })
                    : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                      ? t(safeMeetingErrorKey(errorReason))
                      : t('meetings.openActions.error.generic')}
                </Body>
              </Banner>
            ) : null}
          </View>
        }
        ListEmptyComponent={
          !blockedList && !hasOfflineCachedChecklist && actionsQuery.isPending ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.openActions.loading')} />
              <Body tone="muted">{t('meetings.openActions.loading')}</Body>
            </View>
          ) : !blockedList && (hasOfflineCachedChecklist || !actionsQuery.isError) ? (
            <Banner tone="info">
              <Body tone="muted">{emptyMessage}</Body>
            </Banner>
          ) : undefined
        }
        ListFooterComponent={
          !blockedList && !hasOfflineCachedChecklist && actionsQuery.hasNextPage ? (
            <View style={{ marginTop: 12 }}>
              <SecondaryButton
                label={
                  actionsQuery.isFetchingNextPage
                    ? t('meetings.openActions.loadingMore')
                    : t('meetings.openActions.loadMore')
                }
                busy={actionsQuery.isFetchingNextPage}
                disabled={actionsQuery.isFetchingNextPage}
                onPress={handleLoadMore}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          if (item.kind === 'header') {
            const headerTitle = sanitizeHermesDisplayLine(item.title);
            const headerSubtitle = sanitizeHermesDisplayLine(item.subtitle);
            const headerCount = clampOpenActionsCount(item.count);
            return item.meetingId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={sanitizeHermesDisplayLine(
                  t('meetings.openActions.openMeeting', { title: headerTitle }),
                )}
                onPress={() => onOpenMeeting(item.meetingId!)}
                style={{
                  minHeight: 48,
                  justifyContent: 'center',
                  paddingVertical: 4,
                  gap: 2,
                }}
              >
                <View style={styles.row}>
                  <Text style={[styles.sectionTitle, { color: palette.primary, flex: 1 }]}>
                    {headerSubtitle ? `${headerTitle} (${headerSubtitle})` : headerTitle}
                  </Text>
                  <Badge
                    label={t('meetings.openActions.groupCount', { count: String(headerCount) })}
                    tone="info"
                  />
                </View>
              </Pressable>
            ) : (
              <View style={[styles.row, { paddingVertical: 4 }]}>
                <SectionHeading>{headerTitle}</SectionHeading>
                <Badge
                  label={t('meetings.openActions.groupCount', { count: String(headerCount) })}
                  tone="info"
                />
              </View>
            );
          }

          const row = item.row;
          return (
            <OpenActionCard
              row={row}
              role={role}
              locale={locale}
              isReadOnly={isOffline}
              chartPositions={chartPositions}
              acceptedLocally={Boolean(acceptedIds[row.id])}
              isCompleted={isActionRowOptimisticallyDone(row, optimisticStatuses)}
              acceptBusy={actingItem?.id === row.id && actingItem.mode === 'accept'}
              dismissBusy={actingItem?.id === row.id && actingItem.mode === 'dismiss'}
              toggleBusy={actingItem?.id === row.id && actingItem.mode === 'toggle-status'}
              anyBusy={actingItem !== null}
              feedback={itemFeedback[row.id] ?? null}
              onAccept={(target, positionId) => void handleAcceptRow(target, positionId)}
              onDismiss={handleConfirmDismiss}
              onToggleStatus={(target, nextStatus) =>
                void handleToggleTaskStatus(target, nextStatus)
              }
              onOpenMeeting={onOpenMeeting}
            />
          );
        }}
      />
    </View>
  );
}
