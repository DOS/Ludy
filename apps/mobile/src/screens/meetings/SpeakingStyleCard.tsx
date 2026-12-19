// SPDX-License-Identifier: AGPL-3.0-only
// Speaker Talk-Time & Speaking Style Card for MeetingDetailScreen (#9817, Refs #4889, Slice 3y):
// 100% deterministic (zero AI), backed by `meetings.speakingStyle.get` (sensitive read:
// `staleTime: Infinity`, `refetchOnWindowFocus: false`). Displays strictly factual talk-time share bar,
// WPM (null handled calmly), filler-word count/share + top 3 fillers, longest stretch, stage badge,
// and 1-tap Copy/Share sanitized factual summary.

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import type { SharePort } from '../../platform/share.ts';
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
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { loadMeetingSpeakingStyle, type MeetingActionFailureReason } from './actions.ts';
import { safeMeetingErrorKey } from './model.ts';
import {
  attachSpeakerTalkShares,
  canViewSpeakingStyleCard,
  formatSpeakingClock,
  formatSpeakingPercent,
  formatSpeakingStylePlainText,
  sortSpeakingStyleSpeakers,
  type SpeakingStyle,
  type SpeakingStyleSort,
} from './slice3y-model.ts';

interface SpeakingStyleCardProps {
  meetingId: string;
  meetingTitle: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  hasTranscript: boolean;
  transcriptSignature: string;
  locale: Locale;
  isReadOnly: boolean;
  hasLiveDetail: boolean;
  accessRevoked: boolean;
  sharePort: SharePort;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

type QueryReasonError = Error & {
  reason?: MeetingActionFailureReason;
};

const SORT_OPTIONS: readonly SpeakingStyleSort[] = ['talkTime', 'wpm', 'fillers', 'stretch'];

function sortLabelKey(sort: SpeakingStyleSort) {
  if (sort === 'talkTime') return 'meetings.detail.speakingStyle.sort.talkTime' as const;
  if (sort === 'wpm') return 'meetings.detail.speakingStyle.sort.wpm' as const;
  if (sort === 'fillers') return 'meetings.detail.speakingStyle.sort.fillers' as const;
  return 'meetings.detail.speakingStyle.sort.stretch' as const;
}

export function SpeakingStyleCard(props: SpeakingStyleCardProps) {
  const {
    meetingId,
    meetingTitle,
    serverUrl,
    orgSlug,
    userId,
    role,
    hasTranscript,
    transcriptSignature,
    locale,
    isReadOnly,
    hasLiveDetail,
    accessRevoked,
    sharePort,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;

  const palette = usePalette();
  const qc = useQueryClient();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;

  const [sortBy, setSortBy] = useState<SpeakingStyleSort>('talkTime');
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const [shareActing, setShareActing] = useState(false);
  const [, setSessionTick] = useState(0);

  const mountedRef = useRef(true);
  const shareActingRef = useRef(false);
  const shareSeqRef = useRef(0);
  const observedEpochRef = useRef(meetingsCache.epoch());
  const scopeRef = useRef(currentScope);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedErrRef = useRef<Error | null>(null);
  const notFoundErrRef = useRef<Error | null>(null);
  const seenSigRef = useRef<{ scope: string; sig: string } | null>(null);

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
    scopeRef.current = currentScope;
    revokedErrRef.current = null;
    notFoundErrRef.current = null;
    seenSigRef.current = null;
    shareActingRef.current = false;
    shareSeqRef.current += 1;
    setShareActing(false);
    setSortBy('talkTime');
    setShareFeedback(null);
  }, [currentScope]);

  // Session or cache epoch change (sign-out, org switch, revocation): wipe local state fail-closed.
  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    observedEpochRef.current = observedEpoch;
    return session.subscribe(() => {
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      observedEpochRef.current = curEpoch;
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        !epochChanged &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        userId !== null &&
        bound === userId;
      if (!stillValid) {
        revokedErrRef.current = null;
        notFoundErrRef.current = null;
        seenSigRef.current = null;
        shareActingRef.current = false;
        shareSeqRef.current += 1;
        setShareActing(false);
        setSortBy('talkTime');
        setShareFeedback(null);
      }
      setSessionTick((n) => n + 1);
    });
  }, [serverUrl, orgSlug, userId]);

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      bound === userId
    );
  }

  const eligible = canViewSpeakingStyleCard({ role, hasTranscript, accessRevoked });

  const styleQueryKey = useMemo(
    () => ['meetings', 'speaking-style', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const styleQuery = useQuery<SpeakingStyle, QueryReasonError>({
    queryKey: styleQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingSpeakingStyle(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        {
          meetingId,
          role,
          hasTranscript,
          accessRevoked,
        },
      );
      if (signal.aborted || !isSameOnlineTenantEpoch(startEpoch)) {
        throw new Error('stale-session');
      }
      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        // Revocation and not-found callbacks fire once, from the effect below.
        throw err;
      }
      return outcome.value;
    },
    enabled: eligible && hasLiveDetail && !isReadOnly,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = styleQuery.error;
    if (!err || !err.reason || isReadOnly || accessRevoked) return;
    if (!isSameOnlineTenantEpoch(observedEpochRef.current)) return;
    if (scopeRef.current !== currentScope || !mountedRef.current) return;
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      if (revokedErrRef.current !== err) {
        revokedErrRef.current = err;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      if (notFoundErrRef.current !== err) {
        notFoundErrRef.current = err;
        onMeetingNotFoundRef.current();
      }
    }
  }, [styleQuery.error, isReadOnly, accessRevoked, currentScope]);

  useEffect(() => {
    if (!eligible || isReadOnly || !hasLiveDetail) return;
    const prev = seenSigRef.current;
    seenSigRef.current = { scope: currentScope, sig: transcriptSignature };
    if (prev && prev.scope === currentScope && prev.sig !== transcriptSignature) {
      void qc.invalidateQueries({ queryKey: styleQueryKey, exact: true });
    }
  }, [eligible, isReadOnly, hasLiveDetail, currentScope, transcriptSignature, qc, styleQueryKey]);

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    if (shareActingRef.current) return;
    const data = styleQuery.data;
    if (!data || data.speakers.length === 0) return;
    const text = formatSpeakingStylePlainText({
      meetingTitle,
      style: data,
      locale,
      sortBy,
    });
    if (!text) return;
    const activeScope = currentScope;
    const startEpoch = meetingsCache.epoch();
    shareActingRef.current = true;
    shareSeqRef.current += 1;
    const seq = shareSeqRef.current;
    setShareActing(true);
    setShareFeedback(null);
    const live = () =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      shareSeqRef.current === seq;
    let feedback: { tone: 'info' | 'danger'; text: string } | null = null;
    try {
      if (mode === 'copy') {
        const copied = await sharePort.copyText(text);
        feedback = copied
          ? { tone: 'info', text: t('meetings.detail.speakingStyle.copied') }
          : { tone: 'danger', text: t('meetings.detail.speakingStyle.shareUnavailable') };
      } else {
        const result = await sharePort.shareText({
          title: t('meetings.detail.speakingStyle.title'),
          message: text,
        });
        if (result === 'shared') {
          feedback = { tone: 'info', text: t('meetings.detail.speakingStyle.shared') };
        } else if (result === 'unavailable') {
          feedback = { tone: 'danger', text: t('meetings.detail.speakingStyle.shareUnavailable') };
        }
      }
    } catch {
      feedback = { tone: 'danger', text: t('meetings.detail.speakingStyle.shareUnavailable') };
    } finally {
      if (shareSeqRef.current === seq) {
        shareActingRef.current = false;
        if (mountedRef.current) setShareActing(false);
      }
    }
    if (live()) setShareFeedback(feedback);
  }

  const cur = session.state();
  const sessionMatches =
    cur.status === 'active' &&
    cur.serverUrl === serverUrl &&
    cur.orgSlug === orgSlug &&
    userId !== null &&
    session.boundUserId() === userId;

  if (!eligible || accessRevoked || !sessionMatches) return null;
  if ((!hasLiveDetail || isReadOnly) && !styleQuery.data) return null;
  if (!styleQuery.isPending && !styleQuery.isError && (!styleQuery.data || styleQuery.data.speakers.length === 0)) {
    return null;
  }

  const data = styleQuery.data;
  const sortedSpeakers = data ? sortSpeakingStyleSpeakers(data.speakers, sortBy) : [];
  const speakersWithShares = attachSpeakerTalkShares(sortedSpeakers);

  return (
    <View
      style={[
        styles.card,
        { borderColor: palette.border, backgroundColor: palette.surface, gap: 10 },
      ]}
    >
      <View style={styles.row}>
        <SectionHeading>{t('meetings.detail.speakingStyle.title')}</SectionHeading>
        {data ? (
          <View style={styles.actionsRow}>
            <Badge
              label={
                data.stage === 'draft'
                  ? t('meetings.detail.speakingStyle.stageDraft')
                  : t('meetings.detail.speakingStyle.stagePublished')
              }
              tone={data.stage === 'draft' ? 'warn' : 'info'}
            />
            <Badge
              label={t('meetings.detail.speakingStyle.speakerCount', {
                count: String(data.speakers.length),
              })}
              tone="info"
            />
          </View>
        ) : null}
      </View>
      <Body tone="muted">{t('meetings.detail.speakingStyle.subtitle')}</Body>

      {styleQuery.isPending && hasLiveDetail && !isReadOnly ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.speakingStyle.loading')} />
          <Body tone="muted">{t('meetings.detail.speakingStyle.loading')}</Body>
        </View>
      ) : styleQuery.isError ? (
        <View style={{ gap: 8 }}>
          {styleQuery.error.reason ? (
            <Banner tone="danger">
              <Body tone="danger">{t(safeMeetingErrorKey(styleQuery.error.reason))}</Body>
            </Banner>
          ) : null}
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              disabled={isReadOnly || styleQuery.isFetching}
              busy={styleQuery.isFetching}
              onPress={() => void styleQuery.refetch()}
            />
          </View>
        </View>
      ) : data ? (
        <View style={{ gap: 10 }}>
          {data.speakers.length >= 2 ? (
            <View style={{ gap: 6 }}>
              <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                {t('meetings.detail.speakingStyle.sortLabel')}
              </Text>
              <View style={styles.actionsRow}>
                {SORT_OPTIONS.map((option) => (
                  <ChoiceChip
                    key={option}
                    label={t(sortLabelKey(option))}
                    selected={sortBy === option}
                    onPress={() => setSortBy(option)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          <View style={{ gap: 8 }}>
            {speakersWithShares.map(({ style, talkShare }, idx) => {
              const displayName = style.speaker || t('meetings.detail.speakingStyle.speakerFallback');
              const pctText = formatSpeakingPercent(talkShare, locale);
              const talkClock = formatSpeakingClock(style.seconds);
              const shareWidthPct = `${Math.max(2, Math.round(talkShare * 100))}%` as const;
              const fillerPct = formatSpeakingPercent(style.fillerShare, locale);
              const stretchClock = formatSpeakingClock(style.longestStretchSeconds);

              return (
                <View
                  key={`${idx}-${style.speaker}`}
                  style={{
                    borderWidth: 1,
                    borderColor: palette.border,
                    borderRadius: 10,
                    padding: 10,
                    backgroundColor: palette.background,
                    gap: 6,
                  }}
                >
                  <View style={styles.row}>
                    <Text style={[styles.cardTitle, { color: palette.text, flex: 1 }]}>
                      {displayName}
                    </Text>
                    <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
                      {t('meetings.detail.speakingStyle.talkShare', {
                        time: talkClock,
                        pct: pctText,
                      })}
                    </Text>
                  </View>

                  <View
                    accessibilityRole="progressbar"
                    accessibilityLabel={`${displayName}: ${pctText}`}
                    accessibilityValue={{ min: 0, max: 100, now: Math.round(talkShare * 100) }}
                    style={{
                      height: 8,
                      borderRadius: 4,
                      backgroundColor: palette.border,
                      overflow: 'hidden',
                    }}
                  >
                    <View
                      style={{
                        height: 8,
                        width: shareWidthPct,
                        borderRadius: 4,
                        backgroundColor: palette.primary,
                      }}
                    />
                  </View>

                  <View style={{ gap: 4 }}>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.paceLabel')}: ${
                        style.wordsPerMinute === null
                          ? t('meetings.detail.speakingStyle.paceNone')
                          : t('meetings.detail.speakingStyle.paceValue', {
                              wpm: String(style.wordsPerMinute),
                            })
                      }`}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.fillersLabel')}: ${t(
                        'meetings.detail.speakingStyle.fillersValue',
                        {
                          count: String(style.fillerWords),
                          pct: fillerPct,
                        },
                      )}`}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.topFillersLabel')}: ${
                        style.fillerTop.length === 0
                          ? t('meetings.detail.speakingStyle.topFillersNone')
                          : style.fillerTop.map((f) => `${f.word} x${f.count}`).join(', ')
                      }`}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.stretchLabel')}: ${stretchClock}`}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>

          <Body tone="muted">{t('meetings.detail.speakingStyle.factualNote')}</Body>

          <View style={styles.actionsRow}>
            <SecondaryButton
              label={t('meetings.detail.speakingStyle.copyButton')}
              disabled={shareActing}
              onPress={() => void handleCopyOrShare('copy')}
            />
            <SecondaryButton
              label={t('meetings.detail.speakingStyle.shareButton')}
              disabled={shareActing}
              onPress={() => void handleCopyOrShare('share')}
            />
          </View>

          {shareFeedback ? (
            <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
              <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                {shareFeedback.text}
              </Body>
            </Banner>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
