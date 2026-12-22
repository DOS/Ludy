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
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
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
 * Enforces strict non-null, non-blank user binding (fails closed when either side is null or blank).
 */
export function isMatchingBoundUser(
  bound: string | null,
  expectedUserId: string | null,
): boolean {
  return (
    typeof expectedUserId === 'string' &&
    typeof bound === 'string' &&
    expectedUserId.trim().length > 0 &&
    bound.trim().length > 0 &&
    bound === expectedUserId
  );
}

/**
 * Builds deterministic content-derived decision keys within a meeting so refetches or
 * reordering keep `addedKeys` and `itemFeedback` aligned. Uses Hermes-safe invisible/control/BiDi
 * stripping and NFC normalization so NFD and invisible-character variants dedupe cleanly.
 * Each normalized decision carries a 1-based occurrence suffix (`#1`, `#2`, ...) so duplicate
 * texts remain unique without colliding.
 */
export function buildContextHistoryDecisionKeys(
  meetingId: string,
  decisions: readonly string[],
): string[] {
  const seenCounts = new Map<string, number>();
  const safeMeetingId = sanitizeHermesDisplayLine(meetingId);
  return decisions.map((decision) => {
    const normalized = sanitizeHermesDisplayLine(decision);
    const count = (seenCounts.get(normalized) ?? 0) + 1;
    seenCounts.set(normalized, count);
    return `dec:${safeMeetingId}:${normalized}#${count}`;
  });
}

const ISO_YMD_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

/**
 * Formats a context-history meeting or due date safely, returning `''` for invalid,
 * non-calendar (e.g. `2026-02-31` or `2026-02-31T08:00:00.000Z`), non-string, or
 * unparseable inputs so `Invalid Date` or raw tainted strings never render.
 */
export function formatContextHistoryDate(value: unknown, locale: Locale): string {
  const cleaned = sanitizeHermesDisplayLine(value);
  if (cleaned.length === 0) return '';
  const ymd = ISO_YMD_PREFIX_RE.exec(cleaned);
  if (ymd?.[1] && ymd[2] && ymd[3]) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return '';
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      !Number.isFinite(check.getTime()) ||
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() + 1 !== month ||
      check.getUTCDate() !== day
    ) {
      return '';
    }
    if (cleaned.length === 10) {
      return sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
    }
  }
  const parsed = new Date(cleaned);
  if (!Number.isFinite(parsed.getTime())) return '';
  const formatted = sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
  if (formatted.length === 0 || formatted.toLowerCase() === 'invalid date') return '';
  return formatted;
}

/**
 * Coerces a summary/limit count to a finite non-negative integer.
 */
export function toSafeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function createNullRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

function getOwnValue<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function setOwnValue<T>(record: Record<string, T>, key: string, value: T): Record<string, T> {
  const next = Object.assign(createNullRecord<T>(), record);
  next[key] = value;
  return next;
}

function deleteOwnValue<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record;
  const next = Object.assign(createNullRecord<T>(), record);
  delete next[key];
  return next;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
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

  const historyQueryKey = useMemo(
    () => ['meetings', 'context-history', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const notesQueryKey = useMemo(
    () => ['meetings', 'notes', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const [selectedScope, setSelectedScope] = useState<string | null>(null);
  const [appendingKey, setAppendingKey] = useState<string | null>(null);
  const [retryingHistory, setRetryingHistory] = useState(false);
  const [addedKeys, setAddedKeys] = useState<Record<string, boolean>>(() =>
    createNullRecord<boolean>(),
  );
  const [itemFeedback, setItemFeedback] = useState<Record<string, ItemAppendFeedback>>(() =>
    createNullRecord<ItemAppendFeedback>(),
  );

  const hasBoundUser = typeof userId === 'string' && userId.trim().length > 0;
  const canView = canViewContextHistory({ role });
  const canAppend = canAppendContextHistoryToNotes({ isRecorder, role, isReadOnly });

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const actionSeqRef = useRef(0);
  const activeActionIdRef = useRef<number | null>(null);
  const openTapEpochRef = useRef(0);
  const openMeetingTapLockedRef = useRef(false);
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
  const hasBoundUserRef = useRef(hasBoundUser);
  const qcRef = useRef(qc);
  const latestHistoryQueryKeyRef = useRef<readonly unknown[]>(historyQueryKey);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const scopeRef = useRef(currentScope);
  const prevScopeRef = useRef<{ scope: string; queryKey: readonly unknown[] }>({
    scope: currentScope,
    queryKey: historyQueryKey,
  });

  function purgeHistoryQuery(
    targetKey: readonly unknown[] = historyQueryKey,
    targetQc: ReturnType<typeof useQueryClient> = qcRef.current,
  ) {
    if (typeof targetQc.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries({ queryKey: targetKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc.removeQueries === 'function') {
      try {
        targetQc.removeQueries({ queryKey: targetKey, exact: true });
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  function resetTransientState() {
    actionSeqRef.current += 1;
    activeActionIdRef.current = null;
    actingRef.current = false;
    openTapEpochRef.current += 1;
    openMeetingTapLockedRef.current = false;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    staleAutoRetriedErrRef.current = null;
    if (!mountedRef.current) return;
    setSelectedScope(null);
    setAppendingKey(null);
    setRetryingHistory(false);
    setAddedKeys((prev) => (Object.keys(prev).length === 0 ? prev : createNullRecord<boolean>()));
    setItemFeedback((prev) =>
      Object.keys(prev).length === 0 ? prev : createNullRecord<ItemAppendFeedback>(),
    );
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
      openTapEpochRef.current += 1;
      openMeetingTapLockedRef.current = false;
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      staleAutoRetriedErrRef.current = null;
      purgeHistoryQuery(latestHistoryQueryKeyRef.current, qcRef.current);
    };
  }, []);

  useEffect(() => {
    qcRef.current = qc;
    latestHistoryQueryKeyRef.current = historyQueryKey;
  }, [qc, historyQueryKey]);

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
    hasBoundUserRef.current = hasBoundUser;
  }, [canView, isReadOnly, hasLiveDetail, hasBoundUser]);

  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.scope !== currentScope) {
      purgeHistoryQuery(prev.queryKey);
      prevScopeRef.current = { scope: currentScope, queryKey: historyQueryKey };
    }
    scopeRef.current = currentScope;
    resetTransientState();
  }, [currentScope, historyQueryKey]);

  useEffect(() => {
    if (isReadOnly || !canView || !hasLiveDetail || !hasBoundUser) {
      resetTransientState();
      purgeHistoryQuery(historyQueryKey);
    }
  }, [isReadOnly, canView, hasLiveDetail, hasBoundUser, historyQueryKey]);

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
        purgeHistoryQuery(historyQueryKey);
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
        hasBoundUserRef.current &&
        isCurrentTenantSessionActive()
      ) {
        staleAutoRetriedErrRef.current = staleErr;
        void refetchRef.current().catch(() => {});
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId, historyQueryKey]);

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
    enabled: canView && !isReadOnly && hasLiveDetail && hasBoundUser,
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
      hasBoundUser &&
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
    hasBoundUser,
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
      !hasBoundUser ||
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
        purgeHistoryQuery(historyQueryKey);
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        purgeHistoryQuery(historyQueryKey);
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    historyQuery.isError,
    historyQuery.error,
    canView,
    isReadOnly,
    hasLiveDetail,
    hasBoundUser,
    currentScope,
    historyQueryKey,
    serverUrl,
    orgSlug,
    userId,
  ]);

  if (!canView || isReadOnly || !hasLiveDetail || !hasBoundUser) {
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
    if (anyBusy || !canView || isReadOnly || !hasLiveDetail || !hasBoundUser) return;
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
    const historyErrorText = sanitizeHermesDisplayLine(
      historyErrorReason
        ? formatContextHistoryError({
            reason: historyErrorReason,
            retryAfterSeconds: historyError?.retryAfterSeconds,
          })
        : t(safeMeetingErrorKey('refused')),
    );
    return (
      <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
        <SectionHeading>{t('meetings.detail.contextHistory.heading')}</SectionHeading>
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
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
  const safeMeetingsCount = toSafeNonNegativeInt(counts.meetings);
  const safeDecisionsCount = toSafeNonNegativeInt(counts.decisions);
  const safeOpenItemsCount = toSafeNonNegativeInt(counts.openItems);
  const openMeetingDisabled = anyBusy || !isCurrentTenantSessionActive();

  function formatSafeScopeChipLabel(scope: { kind: ContextHistoryScopeKind; label?: string | null }): string {
    const safeLabel = sanitizeHermesDisplayLine(scope.label);
    return sanitizeHermesDisplayLine(
      formatContextScopeChipLabel(
        { kind: scope.kind, label: safeLabel },
        scopeKindLabel(scope.kind),
      ),
    );
  }

  function handleOpenMeeting(rawTargetMeetingId: string): void {
    if (
      !onOpenMeeting ||
      !mountedRef.current ||
      scopeRef.current !== currentScope ||
      !canViewRef.current ||
      isReadOnlyRef.current ||
      !hasLiveDetailRef.current ||
      !hasBoundUserRef.current ||
      anyBusy ||
      actingRef.current ||
      openMeetingTapLockedRef.current ||
      !isCurrentTenantSessionActive()
    ) {
      return;
    }
    const safeTargetId = sanitizeHermesDisplayLine(rawTargetMeetingId);
    if (safeTargetId.length === 0) return;

    const tapEpoch = openTapEpochRef.current;
    openMeetingTapLockedRef.current = true;
    let releasedByPromise = false;
    try {
      const result: unknown = onOpenMeeting(safeTargetId);
      if (isPromiseLike(result)) {
        releasedByPromise = true;
        void Promise.resolve(result).then(
          () => {
            if (openTapEpochRef.current === tapEpoch) {
              openMeetingTapLockedRef.current = false;
            }
          },
          () => {
            if (openTapEpochRef.current === tapEpoch) {
              openMeetingTapLockedRef.current = false;
            }
          },
        );
      }
    } finally {
      if (!releasedByPromise) {
        queueMicrotask(() => {
          if (openTapEpochRef.current === tapEpoch) {
            openMeetingTapLockedRef.current = false;
          }
        });
      }
    }
  }

  async function handleAppendLine(itemKey: string, line: string) {
    if (anyBusy || !canAppend || !hasBoundUser || !line) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (!isSameTenantEpoch(activeScope, startEpoch)) return;
    const actionId = tryBeginAction();
    if (actionId === null) return;

    setAppendingKey(itemKey);
    setItemFeedback((prev) => deleteOwnValue(prev, itemKey));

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
          purgeHistoryQuery(historyQueryKey);
          onScopeRevokedRef.current();
          return;
        }
        if (outcome.reason === 'not-found') {
          purgeHistoryQuery(historyQueryKey);
          onMeetingNotFoundRef.current();
          return;
        }
        setItemFeedback((prev) =>
          setOwnValue(prev, itemKey, {
            tone: 'danger',
            text: sanitizeHermesDisplayLine(formatContextHistoryError(outcome)),
          }),
        );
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

      setAddedKeys((prev) => setOwnValue(prev, itemKey, true));
      setItemFeedback((prev) =>
        setOwnValue(prev, itemKey, {
          tone: 'info',
          text: outcome.value.alreadyPresent
            ? t('meetings.detail.contextHistory.alreadyInNotes')
            : t('meetings.detail.contextHistory.addedToNotes'),
        }),
      );
    } catch {
      if (isActionCurrent(actionId, activeScope, startEpoch)) {
        setItemFeedback((prev) =>
          setOwnValue(prev, itemKey, {
            tone: 'danger',
            text: sanitizeHermesDisplayLine(t(safeMeetingErrorKey('refused'))),
          }),
        );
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
            count: String(safeMeetingsCount),
          }),
          decisions: t('meetings.detail.contextHistory.decisionsCount', {
            count: String(safeDecisionsCount),
          }),
          openItems: t('meetings.detail.contextHistory.openItemsCount', {
            count: String(safeOpenItemsCount),
          }),
        })}
      </Body>

      {filterableScopes.length > 1 ? (
        <View
          accessibilityLabel={sanitizeHermesDisplayLine(
            t('meetings.detail.contextHistory.filterLabel'),
          )}
          style={styles.actionsRow}
        >
          <ChoiceChip
            label={t('meetings.detail.contextHistory.filterAll')}
            selected={effectiveScope === null}
            disabled={anyBusy}
            onPress={() => {
              if (anyBusy || actingRef.current) return;
              setSelectedScope(null);
            }}
          />
          {filterableScopes.map((scope) => {
            const key = contextScopeFilterKey(scope);
            const selected = effectiveScope === key;
            return (
              <ChoiceChip
                key={key}
                label={formatSafeScopeChipLabel(scope)}
                selected={selected}
                disabled={anyBusy}
                onPress={() => {
                  if (anyBusy || actingRef.current) return;
                  setSelectedScope(selected ? null : key);
                }}
              />
            );
          })}
        </View>
      ) : null}

      <View style={{ gap: 12 }}>
        {visibleMeetings.map((entry) => {
          const safeEntryMeetingId = sanitizeHermesDisplayLine(entry.meetingId);
          const safeTitle = sanitizeHermesDisplayLine(entry.title);
          const heldDate = formatContextHistoryDate(entry.startedAt, locale);
          const decisionKeys = buildContextHistoryDecisionKeys(entry.meetingId, entry.decisions);
          const visibleDecisions = entry.decisions
            .map((decision, idx) => {
              const safeDecision = sanitizeHermesDisplayLine(decision);
              return {
                safeDecision,
                itemKey:
                  decisionKeys[idx] ?? `dec:${safeEntryMeetingId}:${safeDecision}#${idx + 1}`,
              };
            })
            .filter((item) => item.safeDecision.length > 0);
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
                {onOpenMeeting && safeEntryMeetingId.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={sanitizeHermesDisplayLine(
                      t('meetings.detail.contextHistory.openMeetingA11y', {
                        title: safeTitle,
                      }),
                    )}
                    accessibilityState={{ disabled: openMeetingDisabled }}
                    disabled={openMeetingDisabled}
                    onPress={() => handleOpenMeeting(entry.meetingId)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      justifyContent: 'center',
                      alignSelf: 'flex-start',
                      paddingVertical: 4,
                      opacity: openMeetingDisabled ? 0.55 : 1,
                    }}
                  >
                    <Text style={[styles.cardTitle, { color: palette.primary }]}>
                      {safeTitle}
                    </Text>
                  </Pressable>
                ) : (
                  <Text style={[styles.cardTitle, { color: palette.text }]}>{safeTitle}</Text>
                )}

                {heldDate ? (
                  <Text style={[styles.meta, { color: palette.muted }]}>{heldDate}</Text>
                ) : null}

                <View style={styles.actionsRow}>
                  {entry.matchedScopes.map((scope) => (
                    <Badge
                      key={`${entry.meetingId}-${contextScopeFilterKey(scope)}`}
                      label={formatSafeScopeChipLabel(scope)}
                      tone="info"
                    />
                  ))}
                </View>
              </View>

              {visibleDecisions.length > 0 ? (
                <View style={{ gap: 8 }}>
                  <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
                    {t('meetings.detail.contextHistory.decisionsHeading')}
                  </Text>
                  {visibleDecisions.map(({ safeDecision, itemKey }) => {
                    const line = formatContextHistoryNoteLine(safeDecision);
                    const isAdded = getOwnValue(addedKeys, itemKey) === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = getOwnValue(itemFeedback, itemKey) ?? null;

                    return (
                      <View key={itemKey} style={{ gap: 6 }}>
                        <Text style={[styles.body, { color: palette.text }]}>
                          {`- ${safeDecision}`}
                        </Text>
                        {canAppend && line && !isAdded ? (
                          <View style={{ alignSelf: 'flex-start' }}>
                            <SecondaryButton
                              label={
                                isBusy
                                  ? t('meetings.detail.contextHistory.addingToNotes')
                                  : t('meetings.detail.contextHistory.addToNotes')
                              }
                              accessibilityLabel={sanitizeHermesDisplayLine(
                                t('meetings.detail.contextHistory.addDecisionA11y', {
                                  text: safeDecision,
                                }),
                              )}
                              busy={isBusy}
                              disabled={anyBusy}
                              onPress={() => void handleAppendLine(itemKey, line)}
                            />
                          </View>
                        ) : null}
                        {fb ? (
                          fb.tone === 'danger' ? (
                            <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                              <Banner
                                tone="danger"
                                accessibilityRole="alert"
                                accessibilityLiveRegion="assertive"
                              >
                                <Body tone="danger">{fb.text}</Body>
                              </Banner>
                            </View>
                          ) : (
                            <View accessibilityLiveRegion="polite">
                              <Banner tone="info" accessibilityLiveRegion="polite">
                                <Body tone="normal">{fb.text}</Body>
                              </Banner>
                            </View>
                          )
                        ) : null}
                      </View>
                    );
                  })}
                  {entry.decisionsCut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.contextHistory.decisionsCut', {
                        count: String(toSafeNonNegativeInt(CONTEXT_HISTORY_DECISIONS_MAX)),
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
                    const itemKey = `item:${safeEntryMeetingId}:${sanitizeHermesDisplayLine(item.id)}`;
                    const safeItemTitle = sanitizeHermesDisplayLine(item.title);
                    const who = sanitizeHermesDisplayLine(
                      resolveContextHistoryAssignee(item, orgMembers),
                    );
                    const line = formatContextHistoryNoteLine(safeItemTitle, who);
                    const isAdded = getOwnValue(addedKeys, itemKey) === true;
                    const isBusy = appendingKey === itemKey;
                    const fb = getOwnValue(itemFeedback, itemKey) ?? null;
                    const statusKey = item.taskStatus
                      ? contextHistoryTaskStatusLabelKey(item.taskStatus)
                      : null;
                    const dueLabel = item.due ? formatContextHistoryDate(item.due, locale) : '';

                    return (
                      <View key={itemKey} style={{ gap: 6 }}>
                        <Text style={[styles.body, { color: palette.text, fontWeight: '500' }]}>
                          {safeItemTitle}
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
                              accessibilityLabel={sanitizeHermesDisplayLine(
                                t('meetings.detail.contextHistory.addOpenItemA11y', {
                                  title: safeItemTitle,
                                }),
                              )}
                              busy={isBusy}
                              disabled={anyBusy}
                              onPress={() => void handleAppendLine(itemKey, line)}
                            />
                          </View>
                        ) : null}
                        {fb ? (
                          fb.tone === 'danger' ? (
                            <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
                              <Banner
                                tone="danger"
                                accessibilityRole="alert"
                                accessibilityLiveRegion="assertive"
                              >
                                <Body tone="danger">{fb.text}</Body>
                              </Banner>
                            </View>
                          ) : (
                            <View accessibilityLiveRegion="polite">
                              <Banner tone="info" accessibilityLiveRegion="polite">
                                <Body tone="normal">{fb.text}</Body>
                              </Banner>
                            </View>
                          )
                        ) : null}
                      </View>
                    );
                  })}
                  {entry.openItemsCut === true ? (
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {t('meetings.detail.contextHistory.openItemsCut', {
                        count: String(toSafeNonNegativeInt(SERIES_ITEMS_MAX)),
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
            count: String(toSafeNonNegativeInt(CONTEXT_HISTORY_MEETINGS_MAX)),
          })}
        </Text>
      ) : null}
    </View>
  );
}
