// SPDX-License-Identifier: AGPL-3.0-only
// Keyword Tracker Hits card (issue #9756, Refs #4889, Slice 3u):
// 100% deterministic (zero AI), backed by `meetings.tracker.hits` (`refetchOnWindowFocus: false`).
// Displays matched org keyword tracker terms and hit counts; tapping any timestamp chip jumps
// transcript and audio straight to that second (`>= 48px` touch targets).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Body, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadMeetingTrackerHits, type MeetingActionFailureReason } from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  canViewMeetingTrackerHits,
  formatTrackerHitTimestamp,
  TRACKER_SECONDS_MAX,
  TRACKER_TERMS_MAX,
  type MeetingTrackerHits,
} from './model.ts';

export interface MeetingTrackerHitsCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  hasTranscript: boolean;
  transcriptSignature: string;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  onJumpToSecond: (seconds: number) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
  retryAfterSeconds?: number | null;
  isStaleSession?: true;
  scope?: string;
  epoch?: number;
};

function createStaleSessionError(scope: string, epoch: number): QueryReasonError {
  return Object.assign(new Error('stale-session'), {
    isStaleSession: true as const,
    scope,
    epoch,
  });
}

function isStaleSessionError(err: QueryReasonError | null | undefined): boolean {
  return Boolean(
    err && (err.isStaleSession === true || (err.message === 'stale-session' && !err.reason)),
  );
}

export const MAX_TRACKER_HIT_SECONDS = 86_400;
export const MAX_TRACKER_HIT_COUNT = 999_999;

/** Trims a scope string part; returns `''` for non-strings or whitespace-only values. */
export function normalizeTrackerScopePart(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Requires non-empty trimmed serverUrl, orgSlug, userId, and meetingId. */
export function hasValidTrackerScope(input: {
  serverUrl: unknown;
  orgSlug: unknown;
  userId: unknown;
  meetingId: unknown;
}): boolean {
  return (
    normalizeTrackerScopePart(input.serverUrl).length > 0 &&
    normalizeTrackerScopePart(input.orgSlug).length > 0 &&
    normalizeTrackerScopePart(input.userId).length > 0 &&
    normalizeTrackerScopePart(input.meetingId).length > 0
  );
}

/**
 * Enforces strict non-empty user binding: rejects null/blank `boundUserId` or `userId`
 * and requires exact `trimmedUserId === boundUserId`.
 */
export function isStrictlyBoundTrackerUser(boundUserId: unknown, userId: unknown): boolean {
  if (typeof boundUserId !== 'string' || boundUserId.trim().length === 0) {
    return false;
  }
  const trimmedUserId = normalizeTrackerScopePart(userId);
  return trimmedUserId.length > 0 && trimmedUserId === boundUserId;
}

/** Sanitizes a tracker term via Hermes-safe Unicode hygiene (NFC, no controls/BiDi/tags/surrogates). */
export function sanitizeTrackerHitTerm(term: unknown): string {
  return sanitizeHermesDisplayLine(term);
}

/** Clamps a hit count to a finite non-negative integer within `[0, MAX_TRACKER_HIT_COUNT]`. */
export function sanitizeTrackerHitCount(count: unknown): number {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) {
    return 0;
  }
  const floored = Math.floor(count);
  if (!Number.isFinite(floored) || floored <= 0) {
    return 0;
  }
  return Math.min(floored, MAX_TRACKER_HIT_COUNT);
}

/**
 * Guards `hit.seconds` against non-array inputs, skips non-numbers and non-finite numbers,
 * clamps negative/fractional/oversized timestamps to `[0, MAX_TRACKER_HIT_SECONDS]`,
 * and caps the chip count to `TRACKER_SECONDS_MAX`.
 */
export function sanitizeSeekSeconds(seconds: unknown): number[] {
  if (!Array.isArray(seconds)) return [];
  const out: number[] = [];
  for (const sec of seconds) {
    if (out.length >= TRACKER_SECONDS_MAX) break;
    if (typeof sec !== 'number' || !Number.isFinite(sec)) continue;
    const clamped = Math.min(MAX_TRACKER_HIT_SECONDS, Math.max(0, Math.floor(sec)));
    out.push(clamped === 0 ? 0 : clamped);
  }
  return out;
}

export interface SanitizedTrackerHitRow {
  key: string;
  id: string;
  term: string;
  count: number;
  seconds: number[];
  more: boolean;
}

/**
 * Sanitizes tracker hit rows for safe deterministic rendering: drops rows with empty
 * sanitized terms, clamps counts and timestamps, guards non-array inputs, caps total rows,
 * and ensures unique React keys.
 */
export function sanitizeTrackerHitsForRender(hits: unknown): SanitizedTrackerHitRow[] {
  if (!Array.isArray(hits)) return [];
  const out: SanitizedTrackerHitRow[] = [];
  const usedKeys = new Set<string>();
  for (let idx = 0; idx < hits.length; idx += 1) {
    if (out.length >= TRACKER_TERMS_MAX) break;
    const rawHit = hits[idx];
    if (!rawHit || typeof rawHit !== 'object') continue;
    const rec = rawHit as Record<string, unknown>;
    const term = sanitizeTrackerHitTerm(rec['term']);
    if (term.length === 0) continue;
    const rawId = sanitizeHermesDisplayLine(rec['id']);
    const baseId = rawId.length > 0 ? rawId : `hit-${idx}`;
    let key = baseId;
    if (usedKeys.has(key)) {
      let suffix = 2;
      while (usedKeys.has(`${baseId}-${suffix}`)) {
        suffix += 1;
      }
      key = `${baseId}-${suffix}`;
    }
    usedKeys.add(key);
    out.push({
      key,
      id: baseId,
      term,
      count: sanitizeTrackerHitCount(rec['count']),
      seconds: sanitizeSeekSeconds(rec['seconds']),
      more: rec['more'] === true,
    });
  }
  return out;
}

export function MeetingTrackerHitsCard(props: MeetingTrackerHitsCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    hasTranscript,
    transcriptSignature,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    onJumpToSecond,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const trimmedServerUrl = normalizeTrackerScopePart(serverUrl);
  const trimmedOrgSlug = normalizeTrackerScopePart(orgSlug);
  const trimmedUserId = normalizeTrackerScopePart(userId);
  const trimmedMeetingId = normalizeTrackerScopePart(meetingId);
  const hasValidScope = hasValidTrackerScope({
    serverUrl: trimmedServerUrl,
    orgSlug: trimmedOrgSlug,
    userId: trimmedUserId,
    meetingId: trimmedMeetingId,
  });
  const client = useMemo(
    () => (trimmedServerUrl.length > 0 ? clientFor(trimmedServerUrl) : null),
    [trimmedServerUrl],
  );
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const eligible = canViewMeetingTrackerHits({ role, accessRevoked });
  const canQuery = eligible && !isReadOnly && hasLiveDetail && hasTranscript && hasValidScope;

  const hitsQueryKey = useMemo(
    () => ['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const [failClosedScope, setFailClosedScope] = useState<string | null>(null);
  const isScopeFailClosed = failClosedScope === currentScope;

  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const canQueryRef = useRef(canQuery);
  const failClosedRef = useRef(isScopeFailClosed);
  const onJumpToSecondRef = useRef(onJumpToSecond);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const seenSigRef = useRef<{ scope: string; sig: string } | null>(null);
  const staleQueryErrorRef = useRef<QueryReasonError | null>(null);
  const staleRetriedKeyRef = useRef<string | null>(null);
  const isFetchingRef = useRef(false);

  // Synchronize scope, query-eligibility, fail-closed, and jump callback refs during render so
  // in-flight resolutions and taps immediately observe transitions before useEffect flushes.
  scopeRef.current = currentScope;
  canQueryRef.current = canQuery;
  failClosedRef.current = isScopeFailClosed;
  onJumpToSecondRef.current = onJumpToSecond;

  function purgeHitsQuery(
    queryKey: readonly unknown[] = hitsQueryKey,
    targetQc: ReturnType<typeof useQueryClient> = qc,
  ): void {
    if (typeof targetQc?.cancelQueries === 'function') {
      try {
        void Promise.resolve(targetQc.cancelQueries({ queryKey, exact: true })).catch(
          () => undefined,
        );
      } catch {
        // Never block teardown or revocation on query cancel failures.
      }
    }
    if (typeof targetQc?.removeQueries === 'function') {
      try {
        targetQc.removeQueries({ queryKey, exact: true });
      } catch {
        // Never block teardown or revocation on query cache purge failures.
      }
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    seenSigRef.current = null;
    staleRetriedKeyRef.current = null;
    staleQueryErrorRef.current = null;
    setFailClosedScope(null);
    return () => {
      staleQueryErrorRef.current = null;
      purgeHitsQuery(hitsQueryKey, qc);
    };
  }, [currentScope, qc, hitsQueryKey]);

  // Cancel and purge cached tracker hits whenever querying is disallowed or revoked.
  useEffect(() => {
    if (!canQuery) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
      seenSigRef.current = null;
      staleRetriedKeyRef.current = null;
      staleQueryErrorRef.current = null;
      setFailClosedScope(null);
      purgeHitsQuery(hitsQueryKey, qc);
    }
  }, [canQuery, hitsQueryKey, qc]);

  function isSameOnlineTenant(): boolean {
    if (!hasValidScope) return false;
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === trimmedServerUrl &&
      cur.orgSlug === trimmedOrgSlug &&
      isStrictlyBoundTrackerUser(bound, trimmedUserId)
    );
  }

  function isSameOnlineTenantEpoch(startEpoch: number, scopeAtStart: string): boolean {
    return (
      mountedRef.current &&
      scopeRef.current === scopeAtStart &&
      meetingsCache.epoch() === startEpoch &&
      isSameOnlineTenant()
    );
  }

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const sameOnlineTenant =
        !epochChanged &&
        hasValidScope &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === trimmedServerUrl &&
        cur.orgSlug === trimmedOrgSlug &&
        isStrictlyBoundTrackerUser(bound, trimmedUserId);
      if (!sameOnlineTenant) {
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        seenSigRef.current = null;
        staleRetriedKeyRef.current = null;
        staleQueryErrorRef.current = null;
        setFailClosedScope(null);
        purgeHitsQuery(hitsQueryKey, qc);
        return;
      }
      const staleErr = staleQueryErrorRef.current;
      const retryKey = `${scopeRef.current}:${curEpoch}`;
      if (
        mountedRef.current &&
        canQueryRef.current &&
        !failClosedRef.current &&
        staleErr !== null &&
        staleRetriedKeyRef.current !== retryKey &&
        !isFetchingRef.current
      ) {
        staleRetriedKeyRef.current = retryKey;
        void qc.resetQueries({ queryKey: hitsQueryKey, exact: true });
      }
    });
  }, [hasValidScope, trimmedServerUrl, trimmedOrgSlug, trimmedUserId, qc, hitsQueryKey]);

  const hitsQuery = useQuery<MeetingTrackerHits, QueryReasonError>({
    queryKey: hitsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const scopeAtStart = currentScope;
      if (
        !client ||
        signal.aborted ||
        !canQueryRef.current ||
        failClosedRef.current ||
        !isSameOnlineTenantEpoch(startEpoch, scopeAtStart)
      ) {
        throw createStaleSessionError(scopeAtStart, startEpoch);
      }
      const outcome = await loadMeetingTrackerHits(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (
              !signal.aborted &&
              canQueryRef.current &&
              !failClosedRef.current &&
              isSameOnlineTenantEpoch(startEpoch, scopeAtStart)
            ) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId: trimmedMeetingId,
          role,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !canQueryRef.current ||
        failClosedRef.current ||
        !isSameOnlineTenantEpoch(startEpoch, scopeAtStart)
      ) {
        throw createStaleSessionError(scopeAtStart, startEpoch);
      }
      if (!outcome.ok) {
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
          scope: scopeAtStart,
          epoch: startEpoch,
        });
      }
      return outcome.value;
    },
    enabled: canQuery && !isScopeFailClosed,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Reset and recover cleanly when a prior stale-session abort error is observed on scope re-entry.
  useEffect(() => {
    const err = hitsQuery.error;
    const stale = err && isStaleSessionError(err) ? err : null;
    staleQueryErrorRef.current = stale;
    if (!stale) {
      staleRetriedKeyRef.current = null;
    }
    isFetchingRef.current = hitsQuery.isFetching;
    const retryKey = `${currentScope}:${meetingsCache.epoch()}`;
    if (
      mountedRef.current &&
      canQuery &&
      !isScopeFailClosed &&
      stale !== null &&
      !hitsQuery.isFetching &&
      staleRetriedKeyRef.current !== retryKey &&
      isSameOnlineTenant()
    ) {
      staleRetriedKeyRef.current = retryKey;
      void qc.resetQueries({ queryKey: hitsQueryKey, exact: true });
    }
  }, [
    canQuery,
    isScopeFailClosed,
    currentScope,
    hasValidScope,
    hitsQuery.error,
    hitsQuery.isFetching,
    hitsQueryKey,
    qc,
    trimmedServerUrl,
    trimmedOrgSlug,
    trimmedUserId,
  ]);

  // Follow transcript changes (edits, word replace, redactions, publish) without firing a redundant read on initial load.
  useEffect(() => {
    if (!canQuery || isScopeFailClosed || !isSameOnlineTenant()) return;
    if (seenSigRef.current === null || seenSigRef.current.scope !== currentScope) {
      seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
      return;
    }
    const prevSig = seenSigRef.current.sig;
    if (prevSig === transcriptSignature) return;
    seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
    if (transcriptSignature === 'none') {
      return;
    }
    if (prevSig === 'none' && !(hitsQuery.dataUpdatedAt > 0)) {
      return;
    }
    void qc.invalidateQueries({ queryKey: hitsQueryKey, exact: true });
  }, [
    currentScope,
    transcriptSignature,
    canQuery,
    isScopeFailClosed,
    hasValidScope,
    hitsQuery.dataUpdatedAt,
    qc,
    hitsQueryKey,
    trimmedServerUrl,
    trimmedOrgSlug,
    trimmedUserId,
  ]);

  useEffect(() => {
    const err = hitsQuery.error;
    if (!err || isStaleSessionError(err)) {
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
      !canQuery ||
      !isSameOnlineTenant() ||
      scopeRef.current !== currentScope ||
      err.scope !== currentScope ||
      typeof err.epoch !== 'number' ||
      meetingsCache.epoch() !== err.epoch
    ) {
      return;
    }
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        setFailClosedScope(currentScope);
        purgeHitsQuery(hitsQueryKey, qc);
        onScopeRevokedRef.current();
      }
      return;
    }
    if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        setFailClosedScope(currentScope);
        purgeHitsQuery(hitsQueryKey, qc);
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    hitsQuery.error,
    canQuery,
    currentScope,
    hasValidScope,
    trimmedServerUrl,
    trimmedOrgSlug,
    trimmedUserId,
    hitsQueryKey,
    qc,
  ]);

  const isStaleError = hitsQuery.isError && isStaleSessionError(hitsQuery.error);
  const visibleHits = useMemo(
    () => sanitizeTrackerHitsForRender(hitsQuery.data?.hits),
    [hitsQuery.data?.hits],
  );

  // Absent when viewer, offline, unbound, fail-closed, blank scope, no transcript, loading, error, or no tracked words matched.
  if (
    !canQuery ||
    isScopeFailClosed ||
    !isSameOnlineTenant() ||
    hitsQuery.isPending ||
    (hitsQuery.isError && !isStaleError) ||
    !hitsQuery.data ||
    visibleHits.length === 0
  ) {
    return null;
  }

  const renderScope = currentScope;
  const renderEpoch = meetingsCache.epoch();

  function handleJumpToSecond(
    seconds: number,
    scopeAtRender: string,
    epochAtRender: number,
  ): void {
    if (
      !mountedRef.current ||
      !canQueryRef.current ||
      failClosedRef.current ||
      scopeRef.current !== scopeAtRender ||
      meetingsCache.epoch() !== epochAtRender ||
      !isSameOnlineTenant()
    ) {
      return;
    }
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) {
      return;
    }
    const safeSec = Math.min(MAX_TRACKER_HIT_SECONDS, Math.max(0, Math.floor(seconds)));
    onJumpToSecondRef.current(safeSec === 0 ? 0 : safeSec);
  }

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={{ gap: 4 }}>
        <SectionHeading>{t('meetings.detail.trackers.title')}</SectionHeading>
        <Body tone="muted">{t('meetings.detail.trackers.desc')}</Body>
      </View>

      <View style={{ gap: 10 }}>
        {visibleHits.map((hit) => (
          <View
            key={hit.key}
            style={{
              borderWidth: 1,
              borderColor: palette.border,
              borderRadius: 10,
              padding: 10,
              backgroundColor: palette.background,
              gap: 8,
            }}
          >
            <View style={styles.row}>
              <Text style={[styles.body, { color: palette.text, fontWeight: '600', flex: 1 }]}>
                {hit.term}
              </Text>
              <Badge
                label={t('meetings.detail.trackers.times', { count: String(hit.count) })}
                tone="info"
              />
            </View>

            <View style={styles.actionsRow}>
              {hit.seconds.map((safeSec, idx) => {
                const timeLabel = formatTrackerHitTimestamp(safeSec);
                return (
                  <Pressable
                    key={`${hit.key}-${safeSec}-${idx}`}
                    accessibilityRole="button"
                    accessibilityLabel={sanitizeHermesDisplayLine(
                      t('meetings.detail.trackers.jumpA11y', {
                        term: hit.term,
                        time: timeLabel,
                      }),
                    )}
                    onPress={() => handleJumpToSecond(safeSec, renderScope, renderEpoch)}
                    style={{
                      minHeight: 48,
                      minWidth: 48,
                      paddingHorizontal: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: palette.border,
                      backgroundColor: palette.surface,
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 14,
                        fontWeight: '600',
                        color: palette.primary,
                      }}
                    >
                      {timeLabel}
                    </Text>
                  </Pressable>
                );
              })}
              {hit.more ? (
                <View style={{ justifyContent: 'center', minHeight: 48, paddingHorizontal: 4 }}>
                  <Body tone="muted">{t('meetings.detail.trackers.more')}</Body>
                </View>
              ) : null}
            </View>
          </View>
        ))}
      </View>
    </View>
  );
}
