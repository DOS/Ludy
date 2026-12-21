// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Prior Context History card ("Ngữ cảnh từ các buổi họp trước"): surfaces published decisions
// and still-open action items from up to 5 earlier readable meetings sharing a customer/deal/project link,
// with scope filters, direct source-meeting navigation, and 1-tap safe append into recorder rough notes.
// Deterministic: zero AI calls (issue #9658, Refs #4889).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import {
  Badge,
  Banner,
  Body,
  ChoiceChip,
  SecondaryButton,
  SectionHeading,
} from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import { formatDateShort, type Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  appendContextHistoryItemToNotes,
  loadMeetingContextHistory,
  type MeetingActionFailureReason,
} from './actions.ts';
import {
  activeContextHistoryScopes,
  canAppendContextHistoryToNotes,
  canViewContextHistory,
  CONTEXT_HISTORY_DECISIONS_MAX,
  CONTEXT_HISTORY_MEETINGS_MAX,
  contextHistoryTaskStatusLabelKey,
  contextScopeFilterKey,
  filterContextHistoryMeetings,
  formatContextHistoryNoteLine,
  formatContextScopeChipLabel,
  resolveContextHistoryAssignee,
  safeMeetingErrorKey,
  SERIES_ITEMS_MAX,
  summarizeContextHistoryMeetings,
  type ContextHistoryScopeKind,
  type MeetingContextHistory,
  type MeetingNotes,
  type OrgMemberSummary,
} from './model.ts';

export interface MeetingContextHistoryCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isRecorder: boolean;
  orgMembers: readonly OrgMemberSummary[];
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  onOpenMeeting?: (meetingId: string) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  staleSession?: true;
  epoch?: number;
  scope?: string;
};

type ItemAppendFeedback = {
  tone: 'info' | 'danger';
  text: string;
};

/**
 * Identifies the internal `stale-session` sentinel thrown on tenant/epoch mismatch
 * so UI error banners never flash fake red load errors during sign-out or switching.
 */
export function isStaleSessionQueryError(
  error:
    | {
        message?: string;
        reason?: MeetingActionFailureReason;
        staleSession?: true;
      }
    | null
    | undefined,
): boolean {
  return Boolean(
    error &&
      (error.staleSession === true ||
        (error.message === 'stale-session' && error.reason === undefined)),
  );
}

/**
 * Identifies query failure reasons that require failing closed (hiding the card).
 */
export function isFailClosedContextHistoryReason(
  reason: MeetingActionFailureReason | null | undefined,
): boolean {
  return reason === 'module-disabled' || reason === 'auth' || reason === 'not-found';
}

/**
 * Enforces strict user binding when `expectedUserId !== null` instead of fail-open null matching.
 */
export function isMatchingBoundUser(
  bound: string | null,
  expectedUserId: string | null,
): boolean {
  return expectedUserId === null ? bound === null : bound === expectedUserId;
}

/**
 * Builds deterministic content-derived decision keys within a meeting so refetches or
 * reordering keep `addedKeys` and `itemFeedback` aligned. Each normalized decision carries
 * a 1-based occurrence suffix (`#1`, `#2`, ...) so duplicate texts remain unique without colliding.
 */
export function buildContextHistoryDecisionKeys(
  meetingId: string,
  decisions: readonly string[],
): string[] {
  const seenCounts = new Map<string, number>();
  return decisions.map((decision) => {
    const normalized = decision.trim().replace(/\s+/g, ' ');
    const count = (seenCounts.get(normalized) ?? 0) + 1;
    seenCounts.set(normalized, count);
    return `dec:${meetingId}:${normalized}#${count}`;
  });
}

function formatContextHistoryError(outcome: {
  reason: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
}): string {
  if (
    outcome.reason === 'rate-limited' &&
    typeof outcome.retryAfterSeconds === 'number' &&
    Number.isFinite(outcome.retryAfterSeconds) &&
    outcome.retryAfterSeconds > 0
  ) {
    return t('meetings.detail.error.rateLimitedWait', {
      seconds: String(Math.ceil(outcome.retryAfterSeconds)),
    });
  }
  if (outcome.reason === 'stale' || outcome.reason === 'notes-stale') {
    return t('meetings.detail.notes.error.stale');
  }
  return t(safeMeetingErrorKey(outcome.reason));
}

function scopeKindLabel(kind: ContextHistoryScopeKind): string {
  switch (kind) {
    case 'project':
      return t('meetings.detail.contextHistory.scopeKind.project');
    case 'party':
      return t('meetings.detail.contextHistory.scopeKind.party');
    case 'deal':
      return t('meetings.detail.contextHistory.scopeKind.deal');
  }
}

export function MeetingContextHistoryCard(props: MeetingContextHistoryCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isRecorder,
    orgMembers,
    isReadOnly,
    hasLiveDetail,
    onOpenMeeting,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [selectedScope, setSelectedScope] = useState<string | null>(null);
  const [appendingKey, setAppendingKey] = useState<string | null>(null);
  const [retryingHistory, setRetryingHistory] = useState(false);
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>({});
  const [itemFeedback, setItemFeedback] = useState<Record<string, ItemAppendFeedback>>({});

  const canView = canViewContextHistory({ role });
  const canAppend = canAppendContextHistoryToNotes({ isRecorder, role, isReadOnly });

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const actionSeqRef = useRef(0);
  const activeActionIdRef = useRef<number | null>(null);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const staleQueryErrorRef = useRef<QueryReasonError | null>(null);
  const staleAutoRetriedErrRef = useRef<Error | null>(null);
  const isFetchingRef = useRef(false);
  const refetchRef = useRef<() => Promise<unknown>>(async () => undefined);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const canViewRef = useRef(canView);
  const isReadOnlyRef = useRef(isReadOnly);
  const hasLiveDetailRef = useRef(hasLiveDetail);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);

  function resetTransientState() {
    actionSeqRef.current += 1;
    activeActionIdRef.current = null;
    actingRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleAutoRetriedErrRef.current = null;
    if (!mountedRef.current) return;
    setSelectedScope(null);
    setAppendingKey(null);
    setRetryingHistory(false);
    setAddedKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    setItemFeedback((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }

  function isCurrentTenantSessionActive(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      isMatchingBoundUser(bound, userId)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isCurrentTenantSessionActive();
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  function tryBeginAction(): number | null {
    if (!mountedRef.current || activeActionIdRef.current !== null || actingRef.current) {
      return null;
    }
    const nextId = actionSeqRef.current + 1;
    actionSeqRef.current = nextId;
    activeActionIdRef.current = nextId;
    actingRef.current = true;
    return nextId;
  }

  function isActionCurrent(actionId: number, activeScope: string, startEpoch: number): boolean {
    return (
      activeActionIdRef.current === actionId &&
      actionSeqRef.current === actionId &&
      isSameTenantEpoch(activeScope, startEpoch)
    );
  }

  function releaseAction(actionId: number, clearBusy: () => void): void {
    if (activeActionIdRef.current === actionId && actionSeqRef.current === actionId) {
      activeActionIdRef.current = null;
      actingRef.current = false;
      if (mountedRef.current) {
        clearBusy();
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actionSeqRef.current += 1;
      activeActionIdRef.current = null;
      actingRef.current = false;
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      staleAutoRetriedErrRef.current = null;
    };
  }, []);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    canViewRef.current = canView;
    isReadOnlyRef.current = isReadOnly;
    hasLiveDetailRef.current = hasLiveDetail;
  }, [canView, isReadOnly, hasLiveDetail]);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetTransientState();
  }, [currentScope]);

  useEffect(() => {
    if (isReadOnly || !canView || !hasLiveDetail) {
      resetTransientState();
    }
  }, [isReadOnly, canView, hasLiveDetail]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        isMatchingBoundUser(bound, userId);
      if (!stillValid) {
        resetTransientState();
      }
      const staleErr = staleQueryErrorRef.current;
      if (
        mountedRef.current &&
        staleErr !== null &&
        staleAutoRetriedErrRef.current !== staleErr &&
        !isFetchingRef.current &&
        canViewRef.current &&
        !isReadOnlyRef.current &&
        hasLiveDetailRef.current &&
        isCurrentTenantSessionActive()
      ) {
        staleAutoRetriedErrRef.current = staleErr;
        void refetchRef.current().catch(() => {});
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId]);

  const historyQueryKey = useMemo(
    () => ['meetings', 'context-history', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // `meetings.series.contextHistory` is an audited sensitive read: disable focus refetch.
  const historyQuery = useQuery<MeetingContextHistory, QueryReasonError>({
    queryKey: historyQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (
        signal?.aborted ||
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw Object.assign(new Error('stale-session'), {
          staleSession: true as const,
          epoch: startEpoch,
          scope: startScope,
        });
      }
      const outcome = await loadMeetingContextHistory(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal?.aborted &&
              mountedRef.current &&
              scopeRef.current === startScope &&
              isSameTenantSessionEpoch(startEpoch)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        { meetingId, role },
      );

      if (
        signal?.aborted ||
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        !isSameTenantSessionEpoch(startEpoch)
      ) {
        throw Object.assign(new Error('stale-session'), {
          staleSession: true as const,
          epoch: startEpoch,
          scope: startScope,
        });
      }

      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          epoch: startEpoch,
          scope: startScope,
        });
      }

      return outcome.value;
    },
    enabled: canView && !isReadOnly && hasLiveDetail,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = historyQuery.isError ? historyQuery.error : null;
    const staleErr = isStaleSessionQueryError(err) ? err : null;
    staleQueryErrorRef.current = staleErr;
    if (!staleErr) {
      staleAutoRetriedErrRef.current = null;
    }
    isFetchingRef.current = historyQuery.isFetching;
    refetchRef.current = () => historyQuery.refetch();

    if (
      mountedRef.current &&
      staleErr !== null &&
      staleAutoRetriedErrRef.current !== staleErr &&
      !historyQuery.isFetching &&
      canView &&
      !isReadOnly &&
      hasLiveDetail &&
      isCurrentTenantSessionActive()
    ) {
      staleAutoRetriedErrRef.current = staleErr;
      void historyQuery.refetch().catch(() => {});
    }
  }, [
    historyQuery.isError,
    historyQuery.error,
    historyQuery.isFetching,
    historyQuery.refetch,
    canView,
    isReadOnly,
    hasLiveDetail,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
  ]);

  useEffect(() => {
    const err = historyQuery.isError ? historyQuery.error : null;
    if (!err || isStaleSessionQueryError(err)) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      return;
    }
    if (err.reason !== 'module-disabled' && err.reason !== 'auth') {
      revokedErrRef.current = null;
    }
    if (err.reason !== 'not-found') {
      notFoundErrRef.current = null;
    }
    if (
      !mountedRef.current ||
      !canView ||
      isReadOnly ||
      !hasLiveDetail ||
      scopeRef.current !== currentScope
    ) {
      return;
    }
    if (err.scope && err.scope !== scopeRef.current) {
      return;
    }
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (!isSameTenantSessionEpoch(errEpoch)) {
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
  }, [
    historyQuery.isError,
    historyQuery.error,
    canView,
    isReadOnly,
    hasLiveDetail,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
  ]);

  if (!canView || isReadOnly || !hasLiveDetail) {
    return null;
  }

  const anyBusy = appendingKey !== null || retryingHistory;
  const historyError = historyQuery.isError ? historyQuery.error : null;
  const historyErrorReason = historyError?.reason ?? null;
  const historyIsStaleSession = isStaleSessionQueryError(historyError);

  if (isFailClosedContextHistoryReason(historyErrorReason)) {
    return null;
  }

  async function handleRetryHistory() {
    if (anyBusy || !canView || isReadOnly || !hasLiveDetail) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction();
    if (actionId === null) return;
    setRetryingHistory(true);

    try {
      await historyQuery.refetch();
    } catch {
      // Query error state remains surfaced by historyQuery.
    } finally {
      releaseAction(actionId, () => setRetryingHistory(false));
    }
  }

  const showHistoryError =
    historyQuery.isError &&
    !historyIsStaleSession &&
    !isFailClosedContextHistoryReason(historyErrorReason);

  if (showHistoryError) {
    const historyErrorText = historyErrorReason
      ? formatContextHistoryError({
          reason: historyErrorReason,
          retryAfterSeconds: historyError?.retryAfterSeconds,
        })
      : t(safeMeetingErrorKey('refused'));
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('meetings.detail.contextHistory.heading')}</SectionHeading>
        <View accessibilityLiveRegion="polite">
          <Banner tone="danger">
            <Body tone="danger">{historyErrorText}</Body>
          </Banner>
        </View>
        <View style={{ alignSelf: 'flex-start' }}>
          <SecondaryButton
            label={t('meetings.detail.series.retry')}
            busy={retryingHistory}
            disabled={anyBusy || isReadOnly || !hasLiveDetail}
            onPress={() => void handleRetryHistory()}
          />
        </View>
      </View>
    );
  }

  if (historyIsStaleSession) {
    return null;
  }

  const data = historyQuery.data ?? null;
  if (!data || data.meetings.length === 0) {
    return null;
  }

  const filterableScopes = activeContextHistoryScopes(data.scopes, data.meetings);
  const effectiveScope =
    selectedScope !== null && filterableScopes.some((s) => contextScopeFilterKey(s) === selectedScope)
      ? selectedScope
      : null;
  const visibleMeetings = filterContextHistoryMeetings(data.meetings, effectiveScope);
  const counts = summarizeContextHistoryMeetings(visibleMeetings);

  async function handleAppendLine(itemKey: string, line: string) {
    if (anyBusy || !canAppend || !line) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction();
    if (actionId === null) return;

    setAppendingKey(itemKey);
    setItemFeedback((prev) => {
      if (!prev[itemKey]) return prev;
      const next = { ...prev };
      delete next[itemKey];
      return next;
    });

    try {
      const outcome = await appendContextHistoryItemToNotes(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (isActionCurrent(actionId, activeScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          line,
          isRecorder,
          role,
        },
      );

      if (!outcome.ok) {
        if (!isActionCurrent(actionId, activeScope, startEpoch)) return;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          onMeetingNotFoundRef.current();
          return;
        }
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: { tone: 'danger', text: formatContextHistoryError(outcome) },
        }));
        return;
      }

      if (!isActionCurrent(actionId, activeScope, startEpoch)) {
        if (isSameTenantSessionEpoch(startEpoch)) {
          void qc.invalidateQueries({ queryKey: notesQueryKey, exact: true });
        }
        return;
      }

      // Refresh MeetingNotesCard's shared query cache cleanly without touching any unsaved local draft.
      qc.setQueryData<MeetingNotes>(notesQueryKey, {
        meetingId,
        body: outcome.value.body,
        updatedAt: outcome.value.updatedAt,
      });

      setAddedKeys((prev) => ({ ...prev, [itemKey]: true }));
      setItemFeedback((prev) => ({
        ...prev,
        [itemKey]: {
          tone: 'info',
          text: outcome.value.alreadyPresent
            ? t('meetings.detail.contextHistory.alreadyInNotes')
            : t('meetings.detail.contextHistory.addedToNotes'),
        },
      }));
    } catch {
      if (isActionCurrent(actionId, activeScope, startEpoch)) {
        setItemFeedback((prev) => ({
          ...prev,
          [itemKey]: { tone: 'danger', text: t(safeMeetingErrorKey('refused')) },
        }));
      }
    } finally {
      releaseAction(actionId, () => setAppendingKey(null));
    }
  }

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.detail.contextHistory.heading')}</SectionHeading>

      <Body tone="muted">
        {t('meetings.detail.contextHistory.summary', {
          meetings: t('meetings.detail.contextHistory.meetingsCount', {
            count: String(counts.meetings),
          }),
          decisions: t('meetings.detail.contextHistory.decisionsCount', {
            count: String(counts.decisions),
          }),
          openItems: t('meetings.detail.contextHistory.openItemsCount', {
            count: String(counts.openItems),
          }),
        })}
      </Body>

      {filterableScopes.length > 1 ? (
        <View
          accessibilityLabel={t('meetings.detail.contextHistory.filterLabel')}
          style={styles.actionsRow}
        >
          <ChoiceChip
            label={t('meetings.detail.contextHistory.filterAll')}
            selected={effectiveScope === null}
            onPress={() => setSelectedScope(null)}
          />
          {filterableScopes.map((scope) => {
            const key = contextScopeFilterKey(scope);
            const selected = effectiveScope === key;
            return (
              <ChoiceChip
                key={key}
                label={formatContextScopeChipLabel(scope, scopeKindLabel(scope.kind))}
                selected={selected}
                onPress={() => setSelectedScope(selected ? null : key)}
              />
            );
          })}
        </View>
      ) : null}

      <View style={{ gap: 12 }}>
        {visibleMeetings.map((entry) => {
          const heldDate = formatDateShort(entry.startedAt, locale);
          const decisionKeys = buildContextHistoryDecisionKeys(entry.meetingId, entry.decisions);
          return (
            <View
              key={entry.meetingId}
              style={{
                borderWidth: 1,
                borderColor: palette.border,
                borderRadius: 10,
                padding: 12,
                gap: 10,
                backgroundColor: palette.background,
              }}
            >
              <View style={{ gap: 6 }}>
                {onOpenMeeting ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.contextHistory.openMeetingA11y', {
                      title: entry.title,
                    })}
                    accessibilityState={{ disabled: appendingKey !== null }}
                    disabled={appendingKey !== null}
                    onPress={() => {
                      if (appendingKey !== null || actingRef.current) return;
                      onOpenMeeting(entry.meetingId);
                    }}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      justifyContent: 'center',
                      alignSelf: 'flex-start',
                      paddingVertical: 4,
                      opacity: appendingKey !== null ? 0.55 : 1,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.primary }]}>
                      {entry.title}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.cardTitle, { color: palette.text }]}>{entry.title}</Text>
                )}

                {heldDate ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>{heldDate}</Text>
                ) : null}

                <View style={styles.actionsRow}>
                  {entry.matchedScopes.map((scope) => (
                    <Badge
                      key={`${entry.meetingId}-${contextScopeFilterKey(scope)}`}
                      label={formatContextScopeChipLabel(scope, scopeKindLabel(scope.kind))}
                      tone="info"
                    />
                  ))}
                </View>
              </View>

              {entry.decisions.length > 0 ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.contextHistory.decisionsHeading')}
                  </Text>
                  {entry.decisions.map((decision, idx) => {
                    const itemKey =
                      decisionKeys[idx] ??
                      `dec:${entry.meetingId}:${decision.trim().replace(/\s+/g, ' ')}#${idx + 1}`;
                    const line = formatContextHistoryNoteLine(decision);
                    const isAdded = addedKeys[itemKey] === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = itemFeedback[itemKey] ?? null;

                    return (
                      <View key={itemKey} style={{ gap: 6 }}>
                        <Text style={[styles.body, { color: palette.text }]}>
                          {`- ${decision}`}
                        </Text>
                        {canAppend && line && !isAdded ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                isBusy
                                  ? t('meetings.detail.contextHistory.addingToNotes')
                                  : t('meetings.detail.contextHistory.addToNotes')
                              }
                              accessibilityLabel={t(
                                'meetings.detail.contextHistory.addDecisionA11y',
                                { text: decision },
                              )}
                              busy={isBusy}
                              disabled={anyBusy}
                              onPress={() => void handleAppendLine(itemKey, line)}
                            />
                          </View>
                        ) : null}
                        {fb ? (
                          <View accessibilityLiveRegion="polite">
                            <Banner tone={fb.tone === 'danger' ? 'danger' : 'info'}>
                              <Body tone={fb.tone === 'danger' ? 'danger' : 'normal'}>
                                {fb.text}
                              </Body>
                            </Banner>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                  {entry.decisionsCut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.contextHistory.decisionsCut', {
                        count: String(CONTEXT_HISTORY_DECISIONS_MAX),
                      })}
                    </Text>
                  ) : null}
                </View>
              ) : null}

              {entry.openItems.length > 0 ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.contextHistory.openItemsHeading')}
                  </Text>
                  {entry.openItems.map((item) => {
                    const itemKey = `item:${entry.meetingId}:${item.id}`;
                    const who = resolveContextHistoryAssignee(item, orgMembers);
                    const line = formatContextHistoryNoteLine(item.title, who);
                    const isAdded = addedKeys[itemKey] === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = itemFeedback[itemKey] ?? null;
                    const statusKey = item.taskStatus
                      ? contextHistoryTaskStatusLabelKey(item.taskStatus)
                      : null;
                    const dueLabel = item.due ? formatDateShort(item.due, locale) : '';

                    return (
                      <View key={itemKey} style={{ gap: 6 }}>
                        <Text style={[styles.body, { color: palette.text, fontWeight: '500' }]}>
                          {item.title}
                        </Text>
                        <View style={styles.actionsRow}>
                          {who ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>{who}</Text>
                          ) : null}
                          {item.taskHidden === true ? (
                            <Badge
                              label={t('meetings.detail.contextHistory.taskHidden')}
                              tone="info"
                            />
                          ) : item.assigned ? (
                            statusKey ? (
                              <Badge label={t(statusKey)} tone="success" />
                            ) : null
                          ) : (
                            <Badge
                              label={t('meetings.detail.contextHistory.unassigned')}
                              tone="warn"
                            />
                          )}
                          {dueLabel ? (
                            <Text style={[styles.meta, { color: palette.muted }]}>
                              {t('meetings.detail.contextHistory.dueLabel', { date: dueLabel })}
                            </Text>
                          ) : null}
                        </View>
                        {canAppend && line && !isAdded ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                isBusy
                                  ? t('meetings.detail.contextHistory.addingToNotes')
                                  : t('meetings.detail.contextHistory.addToNotes')
                              }
                              accessibilityLabel={t(
                                'meetings.detail.contextHistory.addOpenItemA11y',
                                { title: item.title },
                              )}
                              busy={isBusy}
                              disabled={anyBusy}
                              onPress={() => void handleAppendLine(itemKey, line)}
                            />
                          </View>
                        ) : null}
                        {fb ? (
                          <View accessibilityLiveRegion="polite">
                            <Banner tone={fb.tone === 'danger' ? 'danger' : 'info'}>
                              <Body tone={fb.tone === 'danger' ? 'danger' : 'normal'}>
                                {fb.text}
                              </Body>
                            </Banner>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                  {entry.openItemsCut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.contextHistory.openItemsCut', {
                        count: String(SERIES_ITEMS_MAX),
                      })}
                    </Text>
                  ) : null}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {data.hasMore ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.contextHistory.moreAvailable', {
            count: String(CONTEXT_HISTORY_MEETINGS_MAX),
          })}
        </Text>
      ) : null}
    </View>
  );
}
