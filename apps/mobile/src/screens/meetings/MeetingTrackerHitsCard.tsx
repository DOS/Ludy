// SPDX-License-Identifier: AGPL-3.0-only
// Keyword Tracker Hits card (issue #9756, Refs #4889, Slice 3u):
// 100% deterministic (zero AI), backed by `meetings.tracker.hits` (`refetchOnWindowFocus: false`).
// Displays matched org keyword tracker terms and hit counts; tapping any timestamp chip jumps
// transcript and audio straight to that second (`>= 48px` touch targets).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef } from 'react';
import { Pressable, Text, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Badge, Body, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadMeetingTrackerHits, type MeetingActionFailureReason } from './actions.ts';
import {
  canViewMeetingTrackerHits,
  formatTrackerHitTimestamp,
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

function isStaleSessionError(
  err: QueryReasonError | null | undefined,
): err is QueryReasonError {
  return Boolean(
    err && (err.isStaleSession === true || (err.message === 'stale-session' && !err.reason)),
  );
}

function sanitizeSeekSeconds(seconds: readonly number[]): number[] {
  const out: number[] = [];
  for (const sec of seconds) {
    if (typeof sec !== 'number' || !Number.isFinite(sec)) continue;
    out.push(Math.max(0, Math.floor(sec)));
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
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const eligible = canViewMeetingTrackerHits({ role, accessRevoked });
  const canQuery = eligible && !isReadOnly && hasLiveDetail && hasTranscript && userId !== null;

  const hitsQueryKey = useMemo(
    () => ['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const canQueryRef = useRef(canQuery);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const seenSigRef = useRef<{ scope: string; sig: string } | null>(null);
  const staleQueryErrorRef = useRef<QueryReasonError | null>(null);
  const staleRetriedKeyRef = useRef<string | null>(null);
  const isFetchingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    canQueryRef.current = canQuery;
  }, [canQuery]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    seenSigRef.current = null;
    staleRetriedKeyRef.current = null;
    return () => {
      if (staleQueryErrorRef.current !== null) {
        staleQueryErrorRef.current = null;
        qc.removeQueries({ queryKey: hitsQueryKey, exact: true });
      }
    };
  }, [currentScope, qc, hitsQueryKey]);

  function isSameOnlineTenant(): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      bound !== null &&
      userId !== null &&
      bound === userId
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
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound !== null &&
        userId !== null &&
        bound === userId;
      if (!sameOnlineTenant) {
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        seenSigRef.current = null;
        staleRetriedKeyRef.current = null;
        staleQueryErrorRef.current = null;
        void qc.cancelQueries({ queryKey: hitsQueryKey, exact: true });
        qc.removeQueries({ queryKey: hitsQueryKey, exact: true });
        return;
      }
      const staleErr = staleQueryErrorRef.current;
      const retryKey = `${scopeRef.current}:${curEpoch}`;
      if (
        mountedRef.current &&
        canQueryRef.current &&
        staleErr !== null &&
        staleRetriedKeyRef.current !== retryKey &&
        !isFetchingRef.current
      ) {
        staleRetriedKeyRef.current = retryKey;
        void qc.resetQueries({ queryKey: hitsQueryKey, exact: true });
      }
    });
  }, [serverUrl, orgSlug, userId, qc, hitsQueryKey]);

  const hitsQuery = useQuery<MeetingTrackerHits, QueryReasonError>({
    queryKey: hitsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const scopeAtStart = currentScope;
      if (
        signal.aborted ||
        !canQueryRef.current ||
        !isSameOnlineTenantEpoch(startEpoch, scopeAtStart)
      ) {
        throw createStaleSessionError(scopeAtStart, startEpoch);
      }
      const outcome = await loadMeetingTrackerHits(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (!signal.aborted && isSameOnlineTenantEpoch(startEpoch, scopeAtStart)) {
              void session.reportKernelError(err);
            }
          },
        },
        {
          meetingId,
          role,
          accessRevoked,
        },
      );
      if (
        signal.aborted ||
        !canQueryRef.current ||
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
    enabled: canQuery,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Reset and recover cleanly when a prior stale-session abort error is observed on scope re-entry.
  useEffect(() => {
    const err = hitsQuery.error;
    const stale = isStaleSessionError(err) ? err : null;
    staleQueryErrorRef.current = stale;
    if (!stale) {
      staleRetriedKeyRef.current = null;
    }
    isFetchingRef.current = hitsQuery.isFetching;
    const retryKey = `${currentScope}:${meetingsCache.epoch()}`;
    if (
      mountedRef.current &&
      canQuery &&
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
    currentScope,
    hitsQuery.error,
    hitsQuery.isFetching,
    hitsQueryKey,
    qc,
    serverUrl,
    orgSlug,
    userId,
  ]);

  // Follow transcript changes (edits, word replace, redactions, publish) without firing a redundant read on initial load.
  useEffect(() => {
    if (!canQuery || !isSameOnlineTenant()) return;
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
    hitsQuery.dataUpdatedAt,
    qc,
    hitsQueryKey,
    serverUrl,
    orgSlug,
    userId,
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
  }, [hitsQuery.error, canQuery, currentScope, serverUrl, orgSlug, userId]);

  const isStaleError = hitsQuery.isError && isStaleSessionError(hitsQuery.error);

  // Absent when viewer, offline, unbound, no transcript, loading, error, or no tracked words matched.
  if (
    !canQuery ||
    !isSameOnlineTenant() ||
    hitsQuery.isPending ||
    (hitsQuery.isError && !isStaleError) ||
    !hitsQuery.data ||
    hitsQuery.data.hits.length === 0
  ) {
    return null;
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
        {hitsQuery.data.hits.map((hit) => {
          const safeSeconds = sanitizeSeekSeconds(hit.seconds);
          return (
            <View
              key={hit.id}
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
                {safeSeconds.map((safeSec, idx) => {
                  const timeLabel = formatTrackerHitTimestamp(safeSec);
                  return (
                    <Pressable
                      key={`${hit.id}-${safeSec}-${idx}`}
                      accessibilityRole="button"
                      accessibilityLabel={t('meetings.detail.trackers.jumpA11y', {
                        term: hit.term,
                        time: timeLabel,
                      })}
                      onPress={() => onJumpToSecond(safeSec)}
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
          );
        })}
      </View>
    </View>
  );
}
