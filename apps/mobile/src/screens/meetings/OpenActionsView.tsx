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
};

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
 * Fail-closed user binding: rejects missing/blank userId or an unbound session (`boundUserId === null`).
 */
export function isOpenActionsBoundUser(boundUserId: string | null, userId: string | null): boolean {
  return (
    typeof userId === 'string' &&
    userId.trim().length > 0 &&
    typeof boundUserId === 'string' &&
    boundUserId === userId
  );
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
  acceptBusy: boolean;
  dismissBusy: boolean;
  anyBusy: boolean;
  feedback: { tone: 'info' | 'danger'; text: string } | null;
  onAccept: (row: OpenActionItemRow, positionId: string | null) => void;
  onDismiss: (row: OpenActionItemRow) => void;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const {
    row,
    role,
    locale,
    isReadOnly,
    chartPositions,
    acceptedLocally,
    acceptBusy,
    dismissBusy,
    anyBusy,
    feedback,
    onAccept,
    onDismiss,
    onOpenMeeting,
  } = props;
  const palette = usePalette();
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
  const whoText = typeof row.who === 'string' ? row.who.trim() : '';
  const whenText = typeof row.when === 'string' ? row.when.trim() : '';
  const titleText = typeof row.title === 'string' ? row.title.trim() : '';
  const dueLabel = row.whenDate ? formatDateShort(row.whenDate, locale) : whenText;
  const preselectedSeat =
    state.preselectedSeatId
      ? state.offeredSeats.find((s) => s.id === state.preselectedSeatId) ?? null
      : null;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <View style={styles.actionsRow}>
        {row.overdue ? <Badge label={t('meetings.openActions.overdueBadge')} tone="danger" /> : null}
        {isAccepted ? (
          row.taskHidden ? (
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
        {row.links.map((link, idx) => (
          <Badge key={`${row.id}-lnk-${link.kind}-${link.id}-${idx}`} label={link.name} tone="info" />
        ))}
      </View>

      <Text style={[styles.cardTitle, { color: palette.text }]}>{row.title}</Text>

      {whoText ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.whoLabel', { who: whoText })}
        </Text>
      ) : null}

      {isAccepted && row.assigneeSeat ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.seatLabel', { seat: row.assigneeSeat })}
        </Text>
      ) : null}

      {dueLabel ? (
        <Text style={[styles.meta, { color: row.overdue ? palette.danger : palette.muted }]}>
          {t('meetings.detail.whenLabel', { when: dueLabel })}
        </Text>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('meetings.openActions.openMeeting', { title: row.meetingTitle })}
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
          {row.heldAt
            ? `${row.meetingTitle} (${formatDateShort(row.heldAt, locale)})`
            : row.meetingTitle}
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
              <Text style={[styles.meta, { color: palette.text }]}>
                {t('meetings.detail.seatLabel', { seat: preselectedSeat.title })}
              </Text>
            ) : state.selectableSeats.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text style={[styles.meta, { color: palette.muted }]}>{t('meetings.detail.pickSeatHint')}</Text>
                <View style={styles.actionsRow}>
                  {state.selectableSeats.map((seat) => (
                    <ChoiceChip
                      key={seat.id}
                      label={seat.title}
                      selected={selectedSeatId === seat.id}
                      disabled={anyBusy}
                      onPress={() => setSelectedSeatId(seat.id)}
                    />
                  ))}
                </View>
              </View>
            ) : (
              <Body tone="muted">{t('meetings.detail.noSeatAvailable')}</Body>
            )}

            <View style={styles.actionsRow}>
              <PrimaryButton
                label={acceptBusy ? t('meetings.detail.accepting') : t('meetings.detail.acceptButton')}
                accessibilityLabel={t('meetings.detail.acceptA11y', { title: row.title })}
                busy={acceptBusy}
                disabled={anyBusy || !selectedSeatId || titleText.length === 0}
                onPress={() => onAccept(row, selectedSeatId)}
              />
              {dismissible ? (
                <SecondaryButton
                  label={dismissBusy ? t('meetings.openActions.dismissing') : t('meetings.openActions.dismissButton')}
                  accessibilityLabel={t('meetings.openActions.dismissA11y', { title: row.title })}
                  busy={dismissBusy}
                  disabled={anyBusy}
                  onPress={() => onDismiss(row)}
                />
              ) : null}
            </View>
          </View>
        )
      ) : null}

      {feedback ? (
        <Banner tone={feedback.tone === 'danger' ? 'danger' : 'info'}>
          <Body tone={feedback.tone === 'danger' ? 'danger' : 'normal'}>{feedback.text}</Body>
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
  const skippedContacts = Math.max(0, answer.rows - answer.offered);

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
          {answer.picks.map((pick, index) => (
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
                {`${index + 1}. ${pick.title}`}
              </Text>
              {pick.whenDate ? (
                <Text style={[styles.meta, { color: pick.overdue ? palette.danger : palette.muted }]}>
                  {t('meetings.openActions.focus.dueDate', {
                    date: formatDateShort(pick.whenDate, locale),
                  })}
                </Text>
              ) : null}
              {pick.reason ? (
                <Text style={[styles.body, { color: palette.text }]}>{pick.reason}</Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('meetings.openActions.openMeeting', { title: pick.meetingTitle })}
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
                  {pick.meetingTitle}
                </Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}

      {answer.more ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.more', { count: String(answer.rows) })}
        </Text>
      ) : null}
      {skippedContacts > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.contactSkipped', { count: String(skippedContacts) })}
        </Text>
      ) : null}
      {answer.dropped > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.openActions.focus.dropped', { count: String(answer.dropped) })}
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

  const [actingItem, setActingItem] = useState<{ id: string; mode: 'accept' | 'dismiss' } | null>(null);
  const [acceptedIds, setAcceptedIds] = useState<Record<string, boolean>>({});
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
  const focusSeqRef = useRef(0);
  const focusBusyRef = useRef(false);
  const shareSeqRef = useRef(0);
  const sharingChecklistRef = useRef(false);
  const dismissAlertOpenRef = useRef(false);
  const dismissAlertSeqRef = useRef(0);
  const refreshingRef = useRef(false);
  const refreshSeqRef = useRef(0);
  const scopeRef = useRef(currentScope);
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
    setDismissedIds((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setItemFeedback((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setBannerNotice(null);
    setFocusBusy(false);
    setFocusAnswer(null);
    setFocusError(null);
    setSharingChecklist(false);
  }, []);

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
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedKeyRef.current = null;
    setRevokedReason(null);
    wipeViewLocalState();
  }, [currentScope, wipeViewLocalState]);

  useEffect(() => {
    return session.subscribe(() => {
      if (!mountedRef.current) return;
      setSessionTick((n) => n + 1);
      const stillValid = isOpenActionsSessionBound({
        sessionState: session.state(),
        boundUserId: session.boundUserId(),
        serverUrl,
        orgSlug,
        userId,
      });
      if (!stillValid) {
        revokedKeyRef.current = null;
        setRevokedReason(null);
        wipeViewLocalState();
      }
    });
  }, [serverUrl, orgSlug, userId, wipeViewLocalState]);

  // Clear stale on-demand focus picks whenever query filters change so picks never outlive their filter scope.
  useEffect(() => {
    resetFocusState();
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
    clearRevokedMeetingsQueries(qc, { serverUrl, orgSlug });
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
      const activeScope = currentScope;
      if (!isSameTenantEpoch(activeScope, startEpoch)) {
        throw new Error('stale-session');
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
    if (err && isOpenActionsRevocationReason(err.reason)) {
      const key = `${currentScope}:${err.reason}`;
      if (revokedKeyRef.current !== key) {
        revokedKeyRef.current = key;
        setRevokedReason(err.reason);
        wipeViewLocalState();
        void Promise.resolve(meetingsCache.clearScope({ serverUrl, orgSlug, userId })).catch(() => undefined);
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

  const errorReason = actionsQuery.isError ? (actionsQuery.error.reason ?? null) : null;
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
    if (role === 'viewer' || !sessionBound) {
      onAllCountChange?.(null);
      return;
    }
    if (actionsQuery.isError) {
      const reason = actionsQuery.error.reason;
      if (reason === 'module-disabled' || reason === 'auth' || reason === 'viewer') {
        onAllCountChange?.(null);
      }
      return;
    }
    if (hasQueryFilters) return;
    if (firstPageResult) {
      onAllCountChange?.(firstPageResult.totalOpen);
    }
  }, [role, sessionBound, hasQueryFilters, actionsQuery.isError, actionsQuery.error, firstPageResult, onAllCountChange]);

  function formatOutcomeError(outcome: { reason: MeetingActionFailureReason; retryAfterSeconds?: number | null }): string {
    return outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
      ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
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
      Alert.alert(
        t('meetings.openActions.dismissConfirmTitle'),
        t('meetings.openActions.dismissConfirmBody', { title: row.title }),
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

  const mergedRows = useMemo(
    () =>
      actionsQuery.data
        ? mergeOpenActionPages(actionsQuery.data.pages.map((p) => p.result.rows))
        : [],
    [actionsQuery.data],
  );
  const visibleRows = useMemo(
    () => mergedRows.filter((row) => !dismissedIds[row.id]),
    [mergedRows, dismissedIds],
  );
  const blockedList = isViewer || isModuleDisabled || isForbidden || isOffline || !sessionBound;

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
      refreshingRef.current
    ) {
      return;
    }
    const seq = ++refreshSeqRef.current;
    refreshingRef.current = true;
    setBannerNotice(null);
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
          setFocusError(
            outcome.reason === 'rate-limited' && outcome.retryAfterSeconds
              ? t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) })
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
      visibleRows.length === 0
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(startEpoch)) return;
    const text = formatOpenActionsChecklistForShare({
      rows: visibleRows,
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
                    label={t('meetings.openActions.filter.overdueOnly')}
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
                      {partyOptions.map((option) => (
                        <ChoiceChip
                          key={option.id}
                          label={option.name}
                          selected={selectedPartyId === option.id}
                          onPress={() =>
                            setSelectedPartyId((prev) => (prev === option.id ? null : option.id))
                          }
                        />
                      ))}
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
                      {dealOptions.map((option) => (
                        <ChoiceChip
                          key={option.id}
                          label={option.name}
                          selected={selectedDealId === option.id}
                          onPress={() =>
                            setSelectedDealId((prev) => (prev === option.id ? null : option.id))
                          }
                        />
                      ))}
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
                      {projectOptions.map((option) => (
                        <ChoiceChip
                          key={option.id}
                          label={option.name}
                          selected={selectedProjectId === option.id}
                          onPress={() =>
                            setSelectedProjectId((prev) => (prev === option.id ? null : option.id))
                          }
                        />
                      ))}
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
                      {visibleRows.length > 0 ? (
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
                  <Banner tone="danger">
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

                {firstPageResult && !blockedList && !actionsQuery.isError ? (
                  <View style={styles.actionsRow}>
                    <Badge
                      label={t('meetings.openActions.totalCount', { count: String(firstPageResult.totalOpen) })}
                      tone="info"
                    />
                    {firstPageResult.overdueCount > 0 ? (
                      <Badge
                        label={t('meetings.openActions.overdueCount', { count: String(firstPageResult.overdueCount) })}
                        tone="warn"
                      />
                    ) : null}
                  </View>
                ) : null}
              </View>
            ) : null}

            {bannerNotice ? (
              <Banner tone={bannerNotice.tone}>
                <Body tone={bannerNotice.tone === 'danger' ? 'danger' : 'normal'}>
                  {bannerNotice.text}
                </Body>
              </Banner>
            ) : null}

            {isViewer ? (
              <Banner tone="info">
                <Body tone="muted">{t('meetings.openActions.viewerReadOnly')}</Body>
              </Banner>
            ) : isModuleDisabled ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.moduleDisabled')}</Body>
              </Banner>
            ) : isForbidden ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.detail.error.forbidden')}</Body>
              </Banner>
            ) : isOffline ? (
              <Banner tone="warn">
                <Body tone="warning">{t('meetings.openActions.offlineBanner')}</Body>
              </Banner>
            ) : actionsQuery.isError ? (
              <Banner tone="danger">
                <Body tone="danger">
                  {errorReason === 'rate-limited' && actionsQuery.error.retryAfterSeconds
                    ? t('meetings.detail.error.rateLimitedWait', {
                        seconds: String(actionsQuery.error.retryAfterSeconds),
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
          !blockedList && actionsQuery.isPending ? (
            <View style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}>
              <ActivityIndicator accessibilityLabel={t('meetings.openActions.loading')} />
              <Body tone="muted">{t('meetings.openActions.loading')}</Body>
            </View>
          ) : !blockedList && !actionsQuery.isError ? (
            <Banner tone="info">
              <Body tone="muted">{emptyMessage}</Body>
            </Banner>
          ) : undefined
        }
        ListFooterComponent={
          !blockedList && actionsQuery.hasNextPage ? (
            <View style={{ marginTop: 12 }}>
              <SecondaryButton
                label={
                  actionsQuery.isFetchingNextPage
                    ? t('meetings.openActions.loadingMore')
                    : t('meetings.openActions.loadMore')
                }
                busy={actionsQuery.isFetchingNextPage}
                disabled={actionsQuery.isFetchingNextPage}
                onPress={() => {
                  if (actionsQuery.isFetchingNextPage || !isActiveBoundSession()) return;
                  void actionsQuery.fetchNextPage();
                }}
              />
            </View>
          ) : undefined
        }
        renderItem={({ item }) => {
          if (item.kind === 'header') {
            return item.meetingId ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t('meetings.openActions.openMeeting', { title: item.title })}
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
                    {item.subtitle ? `${item.title} (${item.subtitle})` : item.title}
                  </Text>
                  <Badge
                    label={t('meetings.openActions.groupCount', { count: String(item.count) })}
                    tone="info"
                  />
                </View>
              </Pressable>
            ) : (
              <View style={[styles.row, { paddingVertical: 4 }]}>
                <SectionHeading>{item.title}</SectionHeading>
                <Badge
                  label={t('meetings.openActions.groupCount', { count: String(item.count) })}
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
              acceptBusy={actingItem?.id === row.id && actingItem.mode === 'accept'}
              dismissBusy={actingItem?.id === row.id && actingItem.mode === 'dismiss'}
              anyBusy={actingItem !== null}
              feedback={itemFeedback[row.id] ?? null}
              onAccept={(target, positionId) => void handleAcceptRow(target, positionId)}
              onDismiss={handleConfirmDismiss}
              onOpenMeeting={onOpenMeeting}
            />
          );
        }}
      />
    </View>
  );
}
