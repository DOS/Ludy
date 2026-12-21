// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Decision Register ("Sổ quyết định") sub-tab on MeetingsListScreen: debounced surrogate-safe
// search and scope filters over published decisions across readable meetings, tapping straight to
// the source meeting. Works 100% deterministically with AI off (issue #9658, #11008, #11677, #11084, Refs #4889).

import { type InfiniteData, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  Text,
  TextInput,
  View,
} from 'react-native';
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
import { loadDecisionRegister, type MeetingActionFailureReason } from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  buildDecisionSeriesTitleMap,
  canViewDecisionRegister,
  clearRevokedMeetingsQueries,
  countDecisionSearchWords,
  createMeetingSearchDebouncer,
  DECISION_SEARCH_MAX,
  DECISIONS_PAGE_LIMIT,
  DECISIONS_WORDS_MAX,
  MEETING_SEARCH_DEBOUNCE_MS,
  mergeDecisionPages,
  nextDecisionsOffset,
  normalizeDecisionSearchQuery,
  safeMeetingErrorKey,
  splitMatchedSnippetParts,
  type DecisionRegister,
  type DecisionRegisterRow,
} from './model.ts';

export interface DecisionsViewProps {
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  isReadOnly?: boolean;
  isActiveTab?: boolean;
  headerContent: ReactNode;
  onOpenMeeting: (meetingId: string) => void;
  onScopeRevoked?: (reason: 'module-disabled' | 'auth') => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  epoch?: number;
  scope?: string;
};

const ISO_YMD_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;
const EMPTY_PAGES: DecisionRegister[] = [];

function createStaleSessionError(startEpoch: number, startScope: string): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    epoch: startEpoch,
    scope: startScope,
  });
}

function isRevocationReason(
  reason: MeetingActionFailureReason | undefined,
): reason is 'module-disabled' | 'auth' {
  return reason === 'module-disabled' || reason === 'auth';
}

/**
 * Fail-closed user binding: rejects null, undefined, empty, or whitespace-only user IDs
 * and requires an exact trimmed match against `session.boundUserId()` (#11677).
 */
export function isDecisionsBoundUser(
  bound: string | null | undefined,
  userId: string | null | undefined,
): boolean {
  if (typeof bound !== 'string' || typeof userId !== 'string') return false;
  const trimmedBound = bound.trim();
  const trimmedUser = userId.trim();
  return trimmedBound.length > 0 && trimmedUser.length > 0 && trimmedBound === trimmedUser;
}

/**
 * Identifies internal `stale-session` query aborts or cross-epoch/cross-scope errors so
 * switching tabs, orgs, or accounts never flashes a danger banner or revokes the new tenant (#11677).
 */
export function isStaleDecisionsSessionError(
  error:
    | {
        message?: string;
        reason?: MeetingActionFailureReason;
        isStaleSession?: boolean;
        epoch?: number;
        scope?: string;
      }
    | null
    | undefined,
  context?: {
    currentScope?: string;
    currentEpoch?: number;
  },
): boolean {
  if (!error) return false;
  if (
    error.isStaleSession === true ||
    (error.message === 'stale-session' && error.reason === undefined)
  ) {
    return true;
  }
  if (
    context?.currentScope !== undefined &&
    typeof error.scope === 'string' &&
    error.scope !== context.currentScope
  ) {
    return true;
  }
  if (
    context?.currentEpoch !== undefined &&
    typeof error.epoch === 'number' &&
    error.epoch !== context.currentEpoch
  ) {
    return true;
  }
  return false;
}

/**
 * Sanitizes a retry-after duration to a finite positive integer (rounded up) or `null` when
 * missing, non-finite, zero, or negative (#11677).
 */
export function clampDecisionsRetryAfterSeconds(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  const rounded = Math.ceil(value);
  return Number.isFinite(rounded) && rounded > 0 ? rounded : null;
}

/**
 * Validates and formats a decision meeting date safely, returning `''` for non-string,
 * invalid calendar (e.g. `2026-02-31`), out-of-range, or unparseable inputs (#11677).
 */
export function formatDecisionDate(value: unknown, locale: Locale): string {
  const cleaned = sanitizeHermesDisplayLine(value);
  if (cleaned.length === 0) return '';
  const ymd = ISO_YMD_PREFIX_RE.exec(cleaned);
  if (ymd?.[1] && ymd[2] && ymd[3]) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
      return '';
    }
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
  const parsedYear = parsed.getUTCFullYear();
  if (parsedYear < 1970 || parsedYear > 9999) return '';
  const formatted = sanitizeHermesDisplayLine(formatDateShort(cleaned, locale));
  if (formatted.length === 0 || formatted.toLowerCase() === 'invalid date') return '';
  return formatted;
}

/**
 * Sanitizes filter option labels, drops blank ones and keeps the first option per id, so a
 * repeated id never renders two chips (and two equal React keys) for one filter (#11084).
 */
export function buildDecisionFilterOptions(
  options: readonly { id: string; label: string }[],
): { id: string; label: string }[] {
  const seen = new Set<string>();
  const result: { id: string; label: string }[] = [];
  for (const option of options) {
    const label = sanitizeHermesDisplayLine(option.label);
    if (label.length === 0 || seen.has(option.id)) continue;
    seen.add(option.id);
    result.push({ id: option.id, label });
  }
  return result;
}

/**
 * Caps raw decision search input by Unicode code points without splitting UTF-16 surrogate pairs (#11008).
 */
export function capDecisionSearchInput(
  value: unknown,
  max: number = DECISION_SEARCH_MAX,
): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  const limit = Number.isFinite(max) ? Math.floor(max) : DECISION_SEARCH_MAX;
  if (limit <= 0) return '';
  let count = 0;
  let i = 0;
  while (i < value.length && count < limit) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 2;
        count += 1;
        continue;
      }
    }
    i += 1;
    count += 1;
  }
  return i >= value.length ? value : value.slice(0, i);
}

/** Stable FlatList keyExtractor for decision rows (#11008). */
export function decisionRowKey(item: DecisionRegisterRow): string {
  return `${item.meetingId}:${item.position}`;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function cancelDecisionQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  if (typeof targetQc.cancelQueries !== 'function') return;
  const queryKey =
    scope.userId !== undefined
      ? (['meetings', 'decisions', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'decisions', scope.serverUrl, scope.orgSlug] as const);
  try {
    void Promise.resolve(targetQc.cancelQueries({ queryKey })).catch(() => undefined);
  } catch {
    // Never block revocation or scope transitions on query cancel failures.
  }
}

function purgeDecisionQueriesForScope(
  targetQc: ReturnType<typeof useQueryClient>,
  scope: { serverUrl: string; orgSlug: string; userId?: string },
): void {
  cancelDecisionQueries(targetQc, scope);
  if (typeof targetQc.removeQueries !== 'function') return;
  const queryKey =
    scope.userId !== undefined
      ? (['meetings', 'decisions', scope.serverUrl, scope.orgSlug, scope.userId] as const)
      : (['meetings', 'decisions', scope.serverUrl, scope.orgSlug] as const);
  try {
    targetQc.removeQueries({ queryKey });
  } catch {
    // Never block teardown or sign-out cleanup on query remove failures.
  }
}

function purgeStaleDecisionQueries(
  targetQc: ReturnType<typeof useQueryClient>,
  keepScope: { serverUrl: string; orgSlug: string; userId: string },
): void {
  const isPriorScopeDecisionQuery = (query: { queryKey: readonly unknown[] }): boolean => {
    const key = query.queryKey;
    if (key[0] !== 'meetings' || key[1] !== 'decisions') return false;
    return (
      key[2] !== keepScope.serverUrl ||
      key[3] !== keepScope.orgSlug ||
      key[4] !== keepScope.userId
    );
  };
  try {
    if (typeof targetQc.cancelQueries === 'function') {
      void Promise.resolve(
        targetQc.cancelQueries({
          queryKey: ['meetings', 'decisions'],
          predicate: isPriorScopeDecisionQuery,
        }),
      ).catch(() => undefined);
    }
  } catch {
    // Never block scope/epoch transitions on query cancel failures.
  }
  try {
    if (typeof targetQc.removeQueries === 'function') {
      targetQc.removeQueries({
        queryKey: ['meetings', 'decisions'],
        predicate: isPriorScopeDecisionQuery,
      });
    }
  } catch {
    // Never block scope/epoch transitions on query remove failures.
  }
}

function RowSeparator() {
  return <View style={{ height: 12 }} />;
}

const DecisionRowCard = memo(function DecisionRowCard(props: {
  row: DecisionRegisterRow;
  query: string;
  seriesTitle: string | null;
  locale: Locale;
  disabled?: boolean;
  onOpenMeeting: (meetingId: string) => void;
}) {
  const { row, query, seriesTitle, locale, disabled = false, onOpenMeeting } = props;
  const palette = usePalette();
  const safeMeetingId = sanitizeHermesDisplayLine(row.meetingId);
  const safeText = sanitizeHermesDisplayLine(row.text);
  const safeMeetingTitle = sanitizeHermesDisplayLine(row.meetingTitle);
  const safeSeriesTitle = seriesTitle ? sanitizeHermesDisplayLine(seriesTitle) : '';
  const heldLabel = formatDecisionDate(row.heldAt, locale);
  const parts = useMemo(() => splitMatchedSnippetParts(safeText, query), [safeText, query]);
  const seriesBadgeLabel = safeSeriesTitle
    ? sanitizeHermesDisplayLine(t('meetings.decisions.inSeries', { title: safeSeriesTitle }))
    : '';
  const cardA11yLabel = sanitizeHermesDisplayLine(
    [safeText, safeMeetingTitle, heldLabel, seriesBadgeLabel].filter(Boolean).join('. '),
  );
  const cardA11yHint = sanitizeHermesDisplayLine(
    t('meetings.decisions.openMeetingA11y', { title: safeMeetingTitle }),
  );
  const cardDisabled = disabled || safeMeetingId.length === 0;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={cardA11yLabel}
      accessibilityHint={cardA11yHint}
      accessibilityState={{ disabled: cardDisabled }}
      disabled={cardDisabled}
      onPress={() => {
        if (!cardDisabled) {
          onOpenMeeting(safeMeetingId);
        }
      }}
      style={[
        styles.card,
        {
          minHeight: 48,
          borderColor: palette.border,
          backgroundColor: palette.surface,
          opacity: cardDisabled ? 0.55 : 1,
        },
      ]}
    >
      <Text style={[styles.body, { color: palette.text, fontWeight: '500' }]}>
        {parts.map((part, idx) =>
          part.mark ? (
            <Text
              key={`${row.meetingId}-${row.position}-m-${idx}`}
              style={{
                backgroundColor: palette.warningBg,
                color: palette.warning,
                fontWeight: '700',
              }}
            >
              {part.text}
            </Text>
          ) : (
            <Text key={`${row.meetingId}-${row.position}-m-${idx}`}>{part.text}</Text>
          ),
        )}
      </Text>

      <View style={styles.actionsRow}>
        <Text style={[styles.meta, { color: palette.primary, fontWeight: '600' }]}>
          {safeMeetingTitle}
        </Text>
        {heldLabel ? (
          <Text style={[styles.meta, { color: palette.muted }]}>{heldLabel}</Text>
        ) : null}
      </View>

      {seriesBadgeLabel ? <Badge label={seriesBadgeLabel} tone="info" /> : null}
    </Pressable>
  );
});

export function DecisionsView(props: DecisionsViewProps) {
  const {
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    isReadOnly = false,
    isActiveTab = true,
    headerContent,
    onOpenMeeting,
    onScopeRevoked,
  } = props;
  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const trimmedServerUrl = typeof serverUrl === 'string' ? serverUrl.trim() : '';
  const trimmedOrgSlug = typeof orgSlug === 'string' ? orgSlug.trim() : '';
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  const hasBoundUser = normalizedUserId.length > 0;
  const canView = canViewDecisionRegister({ role });

  const [rawQuery, setRawQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedSeriesId, setSelectedSeriesId] = useState<string | null>(null);
  const [selectedDealId, setSelectedDealId] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [refetchBusy, setRefetchBusy] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [revokedReason, setRevokedReason] = useState<'module-disabled' | 'auth' | null>(null);
  // Session state is not reactive: re-render on session transitions so `isBoundSessionActive`
  // and `decisionsQuery.enabled` stay synced with session status and org/user changes.
  const [, setSessionTick] = useState(0);

  const currentScope = `${serverUrl}\0${orgSlug}\0${normalizedUserId}`;
  const debouncerRef = useRef(createMeetingSearchDebouncer(MEETING_SEARCH_DEBOUNCE_MS));
  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const observedEpochRef = useRef(meetingsCache.epoch());
  const qcRef = useRef(qc);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onOpenMeetingRef = useRef(onOpenMeeting);
  const isActiveTabRef = useRef(isActiveTab);
  const handleRefetchRef = useRef<() => Promise<void>>(async () => undefined);
  const latestScopeRef = useRef({
    serverUrl,
    orgSlug,
    userId: normalizedUserId,
  });
  const revokedErrRef = useRef<Error | null>(null);
  const refetchSeqRef = useRef(0);
  const loadMoreSeqRef = useRef(0);
  const openTapEpochRef = useRef(0);
  const refetchInFlightRef = useRef(false);
  const loadMoreInFlightRef = useRef(false);
  const openMeetingTapLockedRef = useRef(false);

  function resetActionGuards() {
    refetchSeqRef.current += 1;
    loadMoreSeqRef.current += 1;
    openTapEpochRef.current += 1;
    refetchInFlightRef.current = false;
    loadMoreInFlightRef.current = false;
    openMeetingTapLockedRef.current = false;
  }

  function resetBusyState() {
    setRefetchBusy(false);
    setLoadingMore(false);
  }

  function resetLocalFilters() {
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedSeriesId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
  }

  function isActiveBoundSession(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      !isReadOnly &&
      cur.status === 'active' &&
      !cur.readOnly &&
      trimmedServerUrl.length > 0 &&
      trimmedOrgSlug.length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      bound !== null &&
      isDecisionsBoundUser(bound, userId)
    );
  }

  function isSameTenantSessionEpoch(startEpoch: number): boolean {
    return meetingsCache.epoch() === startEpoch && isActiveBoundSession();
  }

  function isSameTenantMountedEpoch(activeScope: string, startEpoch: number): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      isSameTenantSessionEpoch(startEpoch)
    );
  }

  useEffect(() => {
    qcRef.current = qc;
    onScopeRevokedRef.current = onScopeRevoked;
    onOpenMeetingRef.current = onOpenMeeting;
    isActiveTabRef.current = isActiveTab;
    latestScopeRef.current = { serverUrl, orgSlug, userId: normalizedUserId };
  }, [qc, onScopeRevoked, onOpenMeeting, isActiveTab, serverUrl, orgSlug, normalizedUserId]);

  useEffect(() => {
    mountedRef.current = true;
    const debouncer = debouncerRef.current;
    return () => {
      mountedRef.current = false;
      debouncer.cancel();
      resetActionGuards();
      // Decisions are sensitive: do not leave them in the query cache once the screen is gone.
      purgeDecisionQueriesForScope(qcRef.current, latestScopeRef.current);
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
    observedEpochRef.current = meetingsCache.epoch();
    debouncerRef.current.cancel();
    revokedErrRef.current = null;
    setRevokedReason(null);
    resetActionGuards();
    resetBusyState();
    resetLocalFilters();
    purgeStaleDecisionQueries(qcRef.current, {
      serverUrl,
      orgSlug,
      userId: normalizedUserId,
    });
  }, [currentScope, serverUrl, orgSlug, normalizedUserId]);

  const liveEpoch = meetingsCache.epoch();
  useEffect(() => {
    if (liveEpoch !== observedEpochRef.current) {
      observedEpochRef.current = liveEpoch;
      debouncerRef.current.cancel();
      revokedErrRef.current = null;
      resetActionGuards();
      resetBusyState();
      resetLocalFilters();
      purgeStaleDecisionQueries(qcRef.current, latestScopeRef.current);
      if (!isActiveBoundSession()) {
        purgeDecisionQueriesForScope(qcRef.current, latestScopeRef.current);
      }
    }
  }, [liveEpoch]);

  useEffect(() => {
    if (!canView || !hasBoundUser) {
      debouncerRef.current.cancel();
      revokedErrRef.current = null;
      setRevokedReason(null);
      resetActionGuards();
      resetBusyState();
      resetLocalFilters();
      purgeDecisionQueriesForScope(qcRef.current, latestScopeRef.current);
    }
  }, [canView, hasBoundUser]);

  useEffect(() => {
    if (typeof session.subscribe !== 'function') return undefined;
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpochRef.current;
      if (epochChanged) {
        observedEpochRef.current = curEpoch;
      }
      const tenantLost =
        cur.status !== 'active' ||
        trimmedServerUrl.length === 0 ||
        trimmedOrgSlug.length === 0 ||
        cur.serverUrl !== serverUrl ||
        cur.orgSlug !== orgSlug ||
        bound === null ||
        !isDecisionsBoundUser(bound, userId);
      if (tenantLost || epochChanged) {
        debouncerRef.current.cancel();
        revokedErrRef.current = null;
        resetActionGuards();
        purgeStaleDecisionQueries(qcRef.current, {
          serverUrl,
          orgSlug,
          userId: normalizedUserId,
        });
        if (tenantLost) {
          purgeDecisionQueriesForScope(qcRef.current, {
            serverUrl,
            orgSlug,
            userId: normalizedUserId,
          });
        }
        if (mountedRef.current) {
          if (tenantLost) {
            setRevokedReason(null);
          }
          resetBusyState();
          resetLocalFilters();
        }
      } else if (cur.status === 'active' && cur.readOnly) {
        resetActionGuards();
        if (mountedRef.current) {
          resetBusyState();
        }
      }
      if (mountedRef.current) {
        setSessionTick((n) => n + 1);
      }
    });
  }, [serverUrl, orgSlug, userId, normalizedUserId, trimmedServerUrl, trimmedOrgSlug]);

  const isBoundSessionActive = hasBoundUser && isActiveBoundSession();

  const decisionsQueryKey = useMemo(
    () =>
      [
        'meetings',
        'decisions',
        serverUrl,
        orgSlug,
        normalizedUserId,
        debouncedQuery,
        selectedSeriesId ?? '',
        selectedDealId ?? '',
        selectedProjectId ?? '',
        role,
      ] as const,
    [
      serverUrl,
      orgSlug,
      normalizedUserId,
      debouncedQuery,
      selectedSeriesId,
      selectedDealId,
      selectedProjectId,
      role,
    ],
  );

  // `meetings.decisions.list` is an audited sensitive read: disable focus refetch.
  const decisionsQuery = useInfiniteQuery<
    DecisionRegister,
    QueryReasonError,
    InfiniteData<DecisionRegister>,
    typeof decisionsQueryKey,
    number
  >({
    queryKey: decisionsQueryKey,
    initialPageParam: 0,
    queryFn: async ({ pageParam, signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
      }
      const outcome = await loadDecisionRegister(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameTenantMountedEpoch(startScope, startEpoch)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          role,
          q: debouncedQuery,
          seriesId: selectedSeriesId,
          dealId: selectedDealId,
          projectId: selectedProjectId,
          limit: DECISIONS_PAGE_LIMIT,
          offset: pageParam,
        },
      );

      if (signal.aborted || !isSameTenantMountedEpoch(startScope, startEpoch)) {
        throw createStaleSessionError(startEpoch, startScope);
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
    getNextPageParam: (lastPage, _allPages, lastPageParam) =>
      nextDecisionsOffset(lastPageParam, lastPage),
    enabled: canView && isBoundSessionActive && isActiveTab && revokedReason === null,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = decisionsQuery.error;
    if (
      err &&
      !isStaleDecisionsSessionError(err, {
        currentScope,
        currentEpoch: meetingsCache.epoch(),
      }) &&
      isRevocationReason(err.reason)
    ) {
      const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
      if (!isSameTenantMountedEpoch(currentScope, errEpoch)) {
        return;
      }
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        setRevokedReason(err.reason);
        debouncerRef.current.cancel();
        resetActionGuards();
        resetBusyState();
        resetLocalFilters();
        void Promise.resolve(
          meetingsCache.clearScope({
            serverUrl,
            orgSlug,
            userId: normalizedUserId || null,
          }),
        ).catch(() => undefined);
        observedEpochRef.current = meetingsCache.epoch();
        cancelDecisionQueries(qcRef.current, { serverUrl, orgSlug });
        clearRevokedMeetingsQueries(qcRef.current, {
          serverUrl,
          orgSlug,
        });
        onScopeRevokedRef.current?.(err.reason);
      }
    } else if (!err) {
      revokedErrRef.current = null;
    }
  }, [decisionsQuery.error, serverUrl, orgSlug, normalizedUserId, currentScope]);

  const pages = decisionsQuery.data?.pages ?? EMPTY_PAGES;
  const rows = useMemo(() => mergeDecisionPages(pages), [pages]);

  const rawError = decisionsQuery.isError ? decisionsQuery.error : null;
  const isIgnoredError = isStaleDecisionsSessionError(rawError, {
    currentScope,
    currentEpoch: liveEpoch,
  });
  const activeError = rawError && !isIgnoredError ? rawError : null;
  const showQueryError = activeError !== null;
  const errorReason = activeError?.reason ?? null;
  const retryAfterSeconds = clampDecisionsRetryAfterSeconds(activeError?.retryAfterSeconds);
  const isRevokedError = revokedReason !== null || isRevocationReason(errorReason ?? undefined);
  // A dropped connection while the session is still online is recoverable: it keeps the loaded
  // rows, the filters and a Retry button. Only the read-only session hides the register (#11084).
  const isTransientOffline = !isReadOnly && errorReason === 'offline';
  const hasLoadedData = Boolean(decisionsQuery.data && rows.length > 0);
  const fatalError = (showQueryError && (!hasLoadedData || isRevokedError)) || revokedReason !== null;
  const hideData = !canView || !isBoundSessionActive || isReadOnly || isRevokedError || fatalError;

  const firstPage = hideData ? null : (pages[0] ?? null);
  const lastPage = hideData || pages.length === 0 ? null : (pages[pages.length - 1] ?? null);

  const seriesTitleMap = useMemo(() => buildDecisionSeriesTitleMap(pages), [pages]);
  const seriesOptions = useMemo(
    () =>
      buildDecisionFilterOptions(
        (firstPage?.series ?? []).map((option) => ({ id: option.seriesId, label: option.title })),
      ),
    [firstPage],
  );
  const dealOptions = useMemo(
    () =>
      buildDecisionFilterOptions(
        (firstPage?.dealOptions ?? []).map((option) => ({ id: option.id, label: option.name })),
      ),
    [firstPage],
  );
  const projectOptions = useMemo(
    () =>
      buildDecisionFilterOptions(
        (firstPage?.projectOptions ?? []).map((option) => ({ id: option.id, label: option.name })),
      ),
    [firstPage],
  );

  const wordsCount = useMemo(() => countDecisionSearchWords(rawQuery), [rawQuery]);
  const hasFilters =
    normalizeDecisionSearchQuery(rawQuery).length > 0 ||
    debouncedQuery.length > 0 ||
    selectedSeriesId !== null ||
    selectedDealId !== null ||
    selectedProjectId !== null;

  const handleQueryChange = useCallback((next: string) => {
    const capped = capDecisionSearchInput(next);
    setRawQuery(capped);
    const startScope = scopeRef.current;
    const startEpoch = observedEpochRef.current;
    debouncerRef.current.schedule(capped, (value) => {
      if (
        !mountedRef.current ||
        scopeRef.current !== startScope ||
        meetingsCache.epoch() !== startEpoch
      ) {
        return;
      }
      setDebouncedQuery(normalizeDecisionSearchQuery(value));
    });
  }, []);

  const handleSearchSubmit = useCallback(() => {
    debouncerRef.current.flush();
  }, []);

  const handleClearQuery = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
  }, []);

  const handleClearAllFilters = useCallback(() => {
    debouncerRef.current.cancel();
    setRawQuery('');
    setDebouncedQuery('');
    setSelectedSeriesId(null);
    setSelectedDealId(null);
    setSelectedProjectId(null);
  }, []);

  const handleOpenMeeting = useCallback(
    (rawMeetingId: string) => {
      if (
        !mountedRef.current ||
        !isActiveTab ||
        !isActiveTabRef.current ||
        !canView ||
        !isBoundSessionActive ||
        revokedReason !== null ||
        openMeetingTapLockedRef.current ||
        !isSameTenantMountedEpoch(currentScope, observedEpochRef.current)
      ) {
        return;
      }
      if (typeof rawMeetingId !== 'string') return;
      const safeMeetingId = sanitizeHermesDisplayLine(rawMeetingId);
      if (safeMeetingId.length === 0) return;

      const tapEpoch = openTapEpochRef.current;
      openMeetingTapLockedRef.current = true;
      let releasedByPromise = false;
      try {
        const result: unknown = onOpenMeetingRef.current(safeMeetingId);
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
    },
    [
      isActiveTab,
      canView,
      isBoundSessionActive,
      revokedReason,
      currentScope,
      serverUrl,
      orgSlug,
      userId,
      isReadOnly,
    ],
  );

  async function handleRefetch(): Promise<void> {
    if (
      !mountedRef.current ||
      !canView ||
      !isBoundSessionActive ||
      revokedReason !== null ||
      refetchInFlightRef.current ||
      decisionsQuery.isFetching ||
      !isSameTenantMountedEpoch(currentScope, observedEpochRef.current)
    ) {
      return;
    }
    const seq = ++refetchSeqRef.current;
    const activeScope = currentScope;
    refetchInFlightRef.current = true;
    setRefetchBusy(true);
    try {
      await decisionsQuery.refetch();
    } catch {
      // Query error state remains surfaced by decisionsQuery.
    } finally {
      if (refetchSeqRef.current === seq) {
        refetchInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setRefetchBusy(false);
        }
      }
    }
  }

  useEffect(() => {
    handleRefetchRef.current = handleRefetch;
  });

  const handleRetryPress = useCallback(() => {
    void handleRefetchRef.current();
  }, []);

  async function handleLoadMore(): Promise<void> {
    if (
      !mountedRef.current ||
      !canView ||
      !isBoundSessionActive ||
      revokedReason !== null ||
      !decisionsQuery.hasNextPage ||
      loadMoreInFlightRef.current ||
      refetchInFlightRef.current ||
      decisionsQuery.isFetchingNextPage ||
      decisionsQuery.isFetching ||
      !isSameTenantMountedEpoch(currentScope, observedEpochRef.current)
    ) {
      return;
    }
    const seq = ++loadMoreSeqRef.current;
    const activeScope = currentScope;
    loadMoreInFlightRef.current = true;
    setLoadingMore(true);
    try {
      await decisionsQuery.fetchNextPage();
    } catch {
      // Query error state remains surfaced by decisionsQuery.
    } finally {
      if (loadMoreSeqRef.current === seq) {
        loadMoreInFlightRef.current = false;
        if (mountedRef.current && scopeRef.current === activeScope) {
          setLoadingMore(false);
        }
      }
    }
  }

  const renderItem = useCallback(
    ({ item }: { item: DecisionRegisterRow }) => (
      <DecisionRowCard
        row={item}
        query={debouncedQuery}
        seriesTitle={item.seriesId ? (seriesTitleMap.get(item.seriesId) ?? null) : null}
        locale={locale}
        disabled={!isBoundSessionActive || !isActiveTab}
        onOpenMeeting={handleOpenMeeting}
      />
    ),
    [debouncedQuery, seriesTitleMap, locale, isBoundSessionActive, isActiveTab, handleOpenMeeting],
  );

  const retryBusy = refetchBusy || decisionsQuery.isFetching;
  const loadMoreBusy = loadingMore || decisionsQuery.isFetchingNextPage;
  const {
    border: paletteBorder,
    text: paletteText,
    surface: paletteSurface,
    muted: paletteMuted,
  } = palette;

  const listHeader = useMemo(() => {
    const seriesLabel = t('meetings.decisions.filterSeriesLabel');
    const dealLabel = t('meetings.decisions.filterDealLabel');
    const projectLabel = t('meetings.decisions.filterProjectLabel');
    const filterAllLabel = t('meetings.decisions.filterAll');

    return (
      <View style={{ gap: 12, marginBottom: 4 }}>
        {headerContent}

        <View style={{ gap: 4 }}>
          <SectionHeading>{t('meetings.decisions.heading')}</SectionHeading>
          <Body tone="muted">{t('meetings.decisions.hint')}</Body>
        </View>

        {!canView ? (
          <Banner tone="info" accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Body tone="muted">{t('meetings.decisions.viewerReadOnly')}</Body>
          </Banner>
        ) : isReadOnly ? (
          <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Body tone="warning">{t('meetings.decisions.offline')}</Body>
          </Banner>
        ) : isRevokedError ? (
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Body tone="danger">{t('meetings.decisions.error')}</Body>
          </Banner>
        ) : (
          <View style={{ gap: 10 }}>
            <TextInput
              accessibilityLabel={t('meetings.decisions.searchLabel')}
              accessibilityHint={t('meetings.decisions.searchPlaceholder')}
              value={rawQuery}
              onChangeText={handleQueryChange}
              onSubmitEditing={handleSearchSubmit}
              maxLength={DECISION_SEARCH_MAX * 2}
              placeholder={t('meetings.decisions.searchPlaceholder')}
              placeholderTextColor={paletteMuted}
              autoCorrect={false}
              returnKeyType="search"
              style={[
                styles.input,
                {
                  minHeight: 44,
                  borderColor: paletteBorder,
                  color: paletteText,
                  backgroundColor: paletteSurface,
                },
              ]}
            />

            {wordsCount > DECISIONS_WORDS_MAX ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Text style={[styles.meta, { color: paletteMuted }]}>
                  {t('meetings.decisions.wordsMaxHint', { count: String(DECISIONS_WORDS_MAX) })}
                </Text>
              </View>
            ) : null}

            <View style={styles.actionsRow}>
              {rawQuery.length > 0 ? (
                <SecondaryButton
                  label={t('meetings.decisions.searchClear')}
                  onPress={handleClearQuery}
                />
              ) : null}
              {hasFilters ? (
                <SecondaryButton
                  label={t('meetings.decisions.clearFilters')}
                  onPress={handleClearAllFilters}
                />
              ) : null}
            </View>

            {seriesOptions.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text
                  accessibilityRole="header"
                  style={[styles.meta, { color: paletteMuted, fontWeight: '600' }]}
                >
                  {seriesLabel}
                </Text>
                <View accessibilityLabel={seriesLabel} style={styles.actionsRow}>
                  <ChoiceChip
                    label={filterAllLabel}
                    accessibilityLabel={`${seriesLabel}: ${filterAllLabel}`}
                    selected={selectedSeriesId === null}
                    onPress={() => setSelectedSeriesId(null)}
                  />
                  {seriesOptions.map((option) => (
                    <ChoiceChip
                      key={option.id}
                      label={option.label}
                      accessibilityLabel={`${seriesLabel}: ${option.label}`}
                      selected={selectedSeriesId === option.id}
                      onPress={() =>
                        setSelectedSeriesId((prev) => (prev === option.id ? null : option.id))
                      }
                    />
                  ))}
                </View>
              </View>
            ) : null}

            {dealOptions.length > 0 ? (
              <View style={{ gap: 6 }}>
                <Text
                  accessibilityRole="header"
                  style={[styles.meta, { color: paletteMuted, fontWeight: '600' }]}
                >
                  {dealLabel}
                </Text>
                <View accessibilityLabel={dealLabel} style={styles.actionsRow}>
                  <ChoiceChip
                    label={filterAllLabel}
                    accessibilityLabel={`${dealLabel}: ${filterAllLabel}`}
                    selected={selectedDealId === null}
                    onPress={() => setSelectedDealId(null)}
                  />
                  {dealOptions.map((option) => (
                    <ChoiceChip
                      key={option.id}
                      label={option.label}
                      accessibilityLabel={`${dealLabel}: ${option.label}`}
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
                <Text
                  accessibilityRole="header"
                  style={[styles.meta, { color: paletteMuted, fontWeight: '600' }]}
                >
                  {projectLabel}
                </Text>
                <View accessibilityLabel={projectLabel} style={styles.actionsRow}>
                  <ChoiceChip
                    label={filterAllLabel}
                    accessibilityLabel={`${projectLabel}: ${filterAllLabel}`}
                    selected={selectedProjectId === null}
                    onPress={() => setSelectedProjectId(null)}
                  />
                  {projectOptions.map((option) => (
                    <ChoiceChip
                      key={option.id}
                      label={option.label}
                      accessibilityLabel={`${projectLabel}: ${option.label}`}
                      selected={selectedProjectId === option.id}
                      onPress={() =>
                        setSelectedProjectId((prev) => (prev === option.id ? null : option.id))
                      }
                    />
                  ))}
                </View>
              </View>
            ) : null}

            {showQueryError ? (
              <View style={{ gap: 8 }}>
                <Banner
                  tone={isTransientOffline ? 'warn' : 'danger'}
                  accessibilityRole="alert"
                  accessibilityLiveRegion={isTransientOffline ? 'polite' : 'assertive'}
                >
                  <Body tone={isTransientOffline ? 'warning' : 'danger'}>
                    {isTransientOffline
                      ? t('meetings.decisions.offline')
                      : errorReason === 'rate-limited' && retryAfterSeconds !== null
                        ? t('meetings.detail.error.rateLimitedWait', {
                            seconds: String(retryAfterSeconds),
                          })
                        : errorReason === 'rate-limited' || errorReason === 'kernel-step-up'
                          ? t(safeMeetingErrorKey(errorReason))
                          : t('meetings.decisions.error')}
                  </Body>
                </Banner>
                <SecondaryButton
                  label={t('meetings.decisions.retry')}
                  busy={retryBusy}
                  disabled={retryBusy || !isBoundSessionActive}
                  onPress={handleRetryPress}
                />
              </View>
            ) : null}
          </View>
        )}
      </View>
    );
  }, [
    headerContent,
    canView,
    isReadOnly,
    isRevokedError,
    rawQuery,
    handleQueryChange,
    handleSearchSubmit,
    paletteBorder,
    paletteText,
    paletteSurface,
    paletteMuted,
    wordsCount,
    handleClearQuery,
    hasFilters,
    handleClearAllFilters,
    seriesOptions,
    selectedSeriesId,
    dealOptions,
    selectedDealId,
    projectOptions,
    selectedProjectId,
    showQueryError,
    isTransientOffline,
    errorReason,
    retryAfterSeconds,
    retryBusy,
    isBoundSessionActive,
    handleRetryPress,
  ]);

  return (
    <View style={{ flex: 1, backgroundColor: palette.background }}>
      <FlatList
        data={hideData ? [] : rows}
        keyExtractor={decisionRowKey}
        ItemSeparatorComponent={RowSeparator}
        contentContainerStyle={styles.scrollContent}
        refreshControl={
          <RefreshControl
            refreshing={
              canView &&
              isBoundSessionActive &&
              retryBusy &&
              !decisionsQuery.isPending &&
              !decisionsQuery.isFetchingNextPage
            }
            onRefresh={handleRetryPress}
          />
        }
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          hideData || (isIgnoredError && !hasLoadedData) ? undefined : decisionsQuery.isPending ? (
            <View
              accessibilityLiveRegion="polite"
              style={{ paddingVertical: 24, alignItems: 'center', gap: 10 }}
            >
              <ActivityIndicator
                accessibilityRole="progressbar"
                accessibilityLabel={t('meetings.decisions.loading')}
              />
              <Body tone="muted">{t('meetings.decisions.loading')}</Body>
            </View>
          ) : (
            <Banner tone="info" accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Body tone="muted">
                {hasFilters
                  ? t('meetings.decisions.emptyFiltered')
                  : t('meetings.decisions.empty')}
              </Body>
            </Banner>
          )
        }
        ListFooterComponent={
          !hideData && (lastPage?.capped || decisionsQuery.hasNextPage) ? (
            <View style={{ gap: 8, marginTop: 12 }}>
              {lastPage?.capped ? (
                <View accessibilityLiveRegion="polite">
                  <Text style={[styles.meta, { color: palette.muted }]}>
                    {t('meetings.decisions.capped')}
                  </Text>
                </View>
              ) : null}
              {decisionsQuery.hasNextPage ? (
                <SecondaryButton
                  label={
                    loadMoreBusy
                      ? t('meetings.decisions.loadingMore')
                      : t('meetings.decisions.loadMore')
                  }
                  busy={loadMoreBusy}
                  disabled={loadMoreBusy || decisionsQuery.isFetching || !isBoundSessionActive}
                  onPress={() => void handleLoadMore()}
                />
              ) : null}
            </View>
          ) : undefined
        }
        renderItem={renderItem}
      />
    </View>
  );
}
