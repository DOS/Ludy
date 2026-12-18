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

interface MeetingTrackerHitsCardProps {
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
};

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

  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const seenSigRef = useRef<{ scope: string; sig: string } | null>(null);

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
  }, [currentScope]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  const eligible = canViewMeetingTrackerHits({ role, accessRevoked });

  const hitsQueryKey = useMemo(
    () => ['meetings', 'tracker-hits', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  const hitsQuery = useQuery<MeetingTrackerHits, QueryReasonError>({
    queryKey: hitsQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingTrackerHits(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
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
    enabled: eligible && !isReadOnly && hasLiveDetail && hasTranscript,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  // Follow transcript changes (edits, word replace, redactions, publish) without firing a redundant read on initial load.
  useEffect(() => {
    if (!eligible || isReadOnly || !hasLiveDetail || !hasTranscript) return;
    if (seenSigRef.current === null || seenSigRef.current.scope !== currentScope) {
      seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
      return;
    }
    if (seenSigRef.current.sig === 'none') {
      seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
      return;
    }
    if (seenSigRef.current.sig !== transcriptSignature) {
      seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
      void qc.invalidateQueries({ queryKey: hitsQueryKey, exact: true });
    }
  }, [
    currentScope,
    transcriptSignature,
    eligible,
    isReadOnly,
    hasLiveDetail,
    hasTranscript,
    qc,
    hitsQueryKey,
  ]);

  useEffect(() => {
    const err = hitsQuery.error;
    if (!err) {
      revokedErrRef.current = null;
      notFoundErrRef.current = null;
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
  }, [hitsQuery.error]);

  // Absent when viewer, offline, no transcript, loading, error, or no tracked words matched.
  if (
    !eligible ||
    isReadOnly ||
    !hasLiveDetail ||
    !hasTranscript ||
    hitsQuery.isPending ||
    hitsQuery.isError ||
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
        {hitsQuery.data.hits.map((hit) => (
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
              {hit.seconds.map((sec, idx) => {
                const timeLabel = formatTrackerHitTimestamp(sec);
                return (
                  <Pressable
                    key={`${hit.id}-${sec}-${idx}`}
                    accessibilityRole="button"
                    accessibilityLabel={t('meetings.detail.trackers.jumpA11y', {
                      term: hit.term,
                      time: timeLabel,
                    })}
                    onPress={() => onJumpToSecond(sec)}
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
