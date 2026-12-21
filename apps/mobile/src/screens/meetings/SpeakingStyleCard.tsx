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
  epoch?: number;
  stale?: boolean;
};

const SORT_OPTIONS: readonly SpeakingStyleSort[] = ['talkTime', 'wpm', 'fillers', 'stretch'];

const LONE_SURROGATE_RE =
  /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const STRIP_DISPLAY_CHARS_RE =
  /[\p{Cc}\p{Cf}\u034f\u115f\u1160\u180b-\u180e\u2800\u3164\uffa0\u{e0000}-\u{e007f}]/gu;

export function sanitizeSpeakingDisplayText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(LONE_SURROGATE_RE, '')
    .replace(/\u0085/g, ' ')
    .replace(/\s+/gu, ' ')
    .replace(STRIP_DISPLAY_CHARS_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function clampSpeakingUnitShare(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function clampSpeakingNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  const floored = Math.floor(value);
  return floored === 0 ? 0 : floored;
}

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
  const hasNonEmptyIds =
    serverUrl.trim() !== '' &&
    orgSlug.trim() !== '' &&
    userId !== null &&
    userId.trim() !== '' &&
    meetingId.trim() !== '';
  const eligible = canViewSpeakingStyleCard({ role, hasTranscript, accessRevoked });

  const [sortBy, setSortBy] = useState<SpeakingStyleSort>('talkTime');
  const [shareBusyMode, setShareBusyMode] = useState<'copy' | 'share' | null>(null);
  const [retryBusy, setRetryBusy] = useState(false);
  const [blockedKey, setBlockedKey] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState<number>(() => meetingsCache.epoch());
  const [shareFeedback, setShareFeedback] = useState<{
    tone: 'info' | 'danger';
    text: string;
  } | null>(null);

  const shareBusy = shareBusyMode !== null;
  const currentEpoch = meetingsCache.epoch();
  const effectiveEpoch = sessionEpoch === currentEpoch ? sessionEpoch : currentEpoch;
  const isLocallyBlocked =
    blockedKey !== null && blockedKey === callbackDedupeKey(effectiveEpoch);

  const mountedRef = useRef(true);
  const scopeRef = useRef(currentScope);
  const eligibleRef = useRef(eligible);
  const accessRevokedRef = useRef(accessRevoked);
  const isReadOnlyRef = useRef(isReadOnly);
  const shareInFlightRef = useRef(false);
  const shareSeqRef = useRef(0);
  const retryInFlightRef = useRef(false);
  const retrySeqRef = useRef(0);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const revokedKeyRef = useRef<string | null>(null);
  const notFoundKeyRef = useRef<string | null>(null);
  const seenSigRef = useRef<{ scope: string; sig: string; offlineSeen: boolean } | null>(null);

  const styleQueryKey = useMemo(
    () => ['meetings', 'speaking-style', serverUrl, orgSlug, userId ?? '', meetingId] as const,
    [serverUrl, orgSlug, userId, meetingId],
  );

  function resetActionGuards() {
    shareInFlightRef.current = false;
    shareSeqRef.current += 1;
    retryInFlightRef.current = false;
    retrySeqRef.current += 1;
  }

  function callbackDedupeKey(epoch: number): string {
    return `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}:${epoch}`;
  }

  function isSameOnlineTenantEpoch(startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      serverUrl.trim() !== '' &&
      orgSlug.trim() !== '' &&
      meetingId.trim() !== '' &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      bound !== null &&
      userId !== null &&
      userId.trim() !== '' &&
      bound === userId
    );
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetActionGuards();
    };
  }, []);

  useEffect(() => {
    eligibleRef.current = eligible;
    accessRevokedRef.current = accessRevoked;
    isReadOnlyRef.current = isReadOnly;
  }, [eligible, accessRevoked, isReadOnly]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    scopeRef.current = currentScope;
    resetActionGuards();
    revokedKeyRef.current = null;
    notFoundKeyRef.current = null;
    seenSigRef.current = null;
    setSortBy('talkTime');
    setShareBusyMode(null);
    setRetryBusy(false);
    setBlockedKey(null);
    setSessionEpoch(meetingsCache.epoch());
    setShareFeedback(null);
  }, [currentScope]);

  useEffect(() => {
    if (accessRevoked || isReadOnly) {
      resetActionGuards();
      revokedKeyRef.current = null;
      notFoundKeyRef.current = null;
      qc.removeQueries({ queryKey: styleQueryKey, exact: true });
      setShareBusyMode(null);
      setRetryBusy(false);
      setBlockedKey(null);
      setShareFeedback(null);
    }
  }, [accessRevoked, isReadOnly, qc, styleQueryKey]);

  useEffect(() => {
    let observedEpoch = meetingsCache.epoch();
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const curEpoch = meetingsCache.epoch();
      const epochChanged = curEpoch !== observedEpoch;
      observedEpoch = curEpoch;
      const matchesOnlineTenant =
        cur.status === 'active' &&
        !cur.readOnly &&
        serverUrl.trim() !== '' &&
        orgSlug.trim() !== '' &&
        meetingId.trim() !== '' &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        bound !== null &&
        userId !== null &&
        userId.trim() !== '' &&
        bound === userId;
      if (!matchesOnlineTenant) {
        resetActionGuards();
        revokedKeyRef.current = null;
        notFoundKeyRef.current = null;
        qc.removeQueries({ queryKey: styleQueryKey, exact: true });
        if (mountedRef.current) {
          setShareBusyMode(null);
          setRetryBusy(false);
          setBlockedKey(null);
          setShareFeedback(null);
        }
        return;
      }
      if (epochChanged) {
        resetActionGuards();
        qc.removeQueries({ queryKey: styleQueryKey, exact: true });
        if (mountedRef.current) {
          setShareBusyMode(null);
          setRetryBusy(false);
          setBlockedKey(null);
          setShareFeedback(null);
          setSessionEpoch(curEpoch);
          if (eligibleRef.current && !accessRevokedRef.current && !isReadOnlyRef.current) {
            void qc.invalidateQueries({ queryKey: styleQueryKey, exact: true });
          }
        }
      }
    });
  }, [serverUrl, orgSlug, userId, meetingId, qc, styleQueryKey]);

  // Sensitive read (`sensitive: true`): fetch once per mount/invalidation, never refetch on window focus.
  const styleQuery = useQuery<SpeakingStyle, QueryReasonError>({
    queryKey: styleQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const activeScope = currentScope;
      const activeQueryKey = styleQueryKey;
      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        const staleErr: QueryReasonError = new Error('stale-session');
        staleErr.stale = true;
        staleErr.epoch = startEpoch;
        throw staleErr;
      }

      let outcome: Awaited<ReturnType<typeof loadMeetingSpeakingStyle>>;
      try {
        outcome = await loadMeetingSpeakingStyle(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (
                mountedRef.current &&
                scopeRef.current === activeScope &&
                !signal.aborted &&
                isSameOnlineTenantEpoch(startEpoch)
              ) {
                void session.reportKernelError(err);
              }
            },
          },
          {
            meetingId,
            role,
            hasTranscript,
            accessRevoked,
          },
        );
      } catch (err) {
        if (
          signal.aborted ||
          !mountedRef.current ||
          scopeRef.current !== activeScope ||
          !isSameOnlineTenantEpoch(startEpoch) ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          const staleErr: QueryReasonError = new Error('stale-session');
          staleErr.stale = true;
          staleErr.epoch = startEpoch;
          throw staleErr;
        }
        const fallbackErr: QueryReasonError = new Error('refused');
        fallbackErr.reason = 'refused';
        fallbackErr.epoch = startEpoch;
        throw fallbackErr;
      }

      if (
        signal.aborted ||
        !mountedRef.current ||
        scopeRef.current !== activeScope ||
        !isSameOnlineTenantEpoch(startEpoch)
      ) {
        const staleErr: QueryReasonError = new Error('stale-session');
        staleErr.stale = true;
        staleErr.epoch = startEpoch;
        throw staleErr;
      }

      if (!outcome.ok) {
        const err: QueryReasonError = new Error(outcome.reason);
        err.reason = outcome.reason;
        err.epoch = startEpoch;
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          const dedupeKey = callbackDedupeKey(startEpoch);
          if (mountedRef.current && scopeRef.current === activeScope) {
            setBlockedKey(dedupeKey);
          }
          qc.removeQueries({ queryKey: activeQueryKey, exact: true });
          if (mountedRef.current && !accessRevokedRef.current && scopeRef.current === activeScope) {
            if (revokedKeyRef.current !== dedupeKey) {
              revokedKeyRef.current = dedupeKey;
              onScopeRevokedRef.current();
            }
          }
        } else if (outcome.reason === 'not-found') {
          const dedupeKey = callbackDedupeKey(startEpoch);
          if (mountedRef.current && scopeRef.current === activeScope) {
            setBlockedKey(dedupeKey);
          }
          qc.removeQueries({ queryKey: activeQueryKey, exact: true });
          if (mountedRef.current && !accessRevokedRef.current && scopeRef.current === activeScope) {
            if (notFoundKeyRef.current !== dedupeKey) {
              notFoundKeyRef.current = dedupeKey;
              onMeetingNotFoundRef.current();
            }
          }
        }
        throw err;
      }
      return outcome.value;
    },
    enabled: eligible && hasLiveDetail && !isReadOnly && hasNonEmptyIds && !isLocallyBlocked,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });

  useEffect(() => {
    const err = styleQuery.error;
    if (!err || !err.reason || err.stale) return;
    const errEpoch = typeof err.epoch === 'number' ? err.epoch : meetingsCache.epoch();
    if (
      !mountedRef.current ||
      isReadOnly ||
      accessRevoked ||
      scopeRef.current !== currentScope ||
      !isSameOnlineTenantEpoch(errEpoch)
    ) {
      return;
    }
    const dedupeKey = callbackDedupeKey(errEpoch);
    if (err.reason === 'module-disabled' || err.reason === 'auth') {
      setBlockedKey(dedupeKey);
      qc.removeQueries({ queryKey: styleQueryKey, exact: true });
      if (revokedKeyRef.current !== dedupeKey) {
        revokedKeyRef.current = dedupeKey;
        onScopeRevokedRef.current();
      }
    } else if (err.reason === 'not-found') {
      setBlockedKey(dedupeKey);
      qc.removeQueries({ queryKey: styleQueryKey, exact: true });
      if (notFoundKeyRef.current !== dedupeKey) {
        notFoundKeyRef.current = dedupeKey;
        onMeetingNotFoundRef.current();
      }
    }
  }, [
    styleQuery.error,
    isReadOnly,
    accessRevoked,
    currentScope,
    serverUrl,
    orgSlug,
    userId,
    meetingId,
    qc,
    styleQueryKey,
  ]);

  useEffect(() => {
    if (!eligible || !hasNonEmptyIds) return;
    if (isReadOnly || !hasLiveDetail) {
      const prev = seenSigRef.current;
      if (prev && prev.scope === currentScope && !prev.offlineSeen) {
        seenSigRef.current = { ...prev, offlineSeen: true };
      }
      return;
    }
    const prev = seenSigRef.current;
    seenSigRef.current = { scope: currentScope, sig: transcriptSignature, offlineSeen: false };
    if (
      prev &&
      prev.scope === currentScope &&
      (prev.sig !== transcriptSignature || prev.offlineSeen)
    ) {
      void qc.invalidateQueries({ queryKey: styleQueryKey, exact: true });
    }
  }, [
    eligible,
    hasNonEmptyIds,
    isReadOnly,
    hasLiveDetail,
    currentScope,
    transcriptSignature,
    qc,
    styleQueryKey,
  ]);

  async function handleRetry() {
    if (
      !mountedRef.current ||
      retryInFlightRef.current ||
      styleQuery.isFetching ||
      isReadOnly ||
      isReadOnlyRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      !eligible ||
      !eligibleRef.current ||
      !hasLiveDetail ||
      !hasNonEmptyIds
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const seq = ++retrySeqRef.current;
    retryInFlightRef.current = true;
    setRetryBusy(true);
    try {
      await styleQuery.refetch();
    } catch {
      // Query failures surface through styleQuery.error.
    } finally {
      if (scopeRef.current === activeScope && retrySeqRef.current === seq) {
        retryInFlightRef.current = false;
        if (mountedRef.current) {
          setRetryBusy(false);
        }
      }
    }
  }

  async function handleCopyOrShare(mode: 'copy' | 'share') {
    if (
      !mountedRef.current ||
      shareInFlightRef.current ||
      !eligible ||
      !eligibleRef.current ||
      accessRevoked ||
      accessRevokedRef.current ||
      isReadOnly ||
      isReadOnlyRef.current ||
      !hasNonEmptyIds
    ) {
      return;
    }
    const data = styleQuery.data;
    if (!data || data.speakers.length === 0) return;
    const startEpoch = meetingsCache.epoch();
    const activeScope = currentScope;
    if (scopeRef.current !== activeScope || !isSameOnlineTenantEpoch(startEpoch)) {
      return;
    }
    const sanitizedStyle: SpeakingStyle = {
      meetingId: data.meetingId,
      stage: data.stage,
      speakers: data.speakers.map((s) => ({
        speaker: sanitizeSpeakingDisplayText(s.speaker),
        seconds: Number.isFinite(s.seconds) && s.seconds >= 0 ? s.seconds : 0,
        words: clampSpeakingNonNegInt(s.words) ?? 0,
        wordsPerMinute: clampSpeakingNonNegInt(s.wordsPerMinute),
        fillerWords: clampSpeakingNonNegInt(s.fillerWords) ?? 0,
        fillerShare: clampSpeakingUnitShare(s.fillerShare),
        fillerTop: Array.isArray(s.fillerTop)
          ? s.fillerTop.flatMap((entry) => {
              const word = sanitizeSpeakingDisplayText(entry?.word);
              const count = clampSpeakingNonNegInt(entry?.count);
              if (word === '' || count === null || count < 1) return [];
              return [{ word, count }];
            })
          : [],
        longestStretchSeconds:
          Number.isFinite(s.longestStretchSeconds) && s.longestStretchSeconds >= 0
            ? s.longestStretchSeconds
            : 0,
      })),
    };
    const text = formatSpeakingStylePlainText({
      meetingTitle: sanitizeSpeakingDisplayText(meetingTitle),
      style: sanitizedStyle,
      locale,
      sortBy,
    });
    if (!text) return;

    const seq = ++shareSeqRef.current;
    shareInFlightRef.current = true;
    setShareBusyMode(mode);
    setShareFeedback(null);

    const isStillValid = () =>
      mountedRef.current &&
      scopeRef.current === activeScope &&
      shareSeqRef.current === seq &&
      !accessRevokedRef.current &&
      !isReadOnlyRef.current &&
      eligibleRef.current &&
      isSameOnlineTenantEpoch(startEpoch);

    try {
      if (mode === 'copy') {
        const copied = await sharePort.copyText(text);
        if (!isStillValid()) return;
        setShareFeedback(
          copied
            ? { tone: 'info', text: t('meetings.detail.speakingStyle.copied') }
            : { tone: 'danger', text: t('meetings.detail.speakingStyle.shareUnavailable') },
        );
        return;
      }
      const result = await sharePort.shareText({
        title: t('meetings.detail.speakingStyle.title'),
        message: text,
      });
      if (!isStillValid()) return;
      if (result === 'shared') {
        setShareFeedback({ tone: 'info', text: t('meetings.detail.speakingStyle.shared') });
      } else if (result === 'unavailable') {
        setShareFeedback({
          tone: 'danger',
          text: t('meetings.detail.speakingStyle.shareUnavailable'),
        });
      }
    } catch {
      if (!isStillValid()) return;
      setShareFeedback({
        tone: 'danger',
        text: t('meetings.detail.speakingStyle.shareUnavailable'),
      });
    } finally {
      if (scopeRef.current === activeScope && shareSeqRef.current === seq) {
        shareInFlightRef.current = false;
        if (mountedRef.current) {
          setShareBusyMode(null);
        }
      }
    }
  }

  const isStaleOrAbortError =
    styleQuery.isError &&
    (styleQuery.error.stale === true ||
      styleQuery.error.message === 'stale-session' ||
      styleQuery.error.name === 'AbortError');

  if (
    !eligible ||
    accessRevoked ||
    isReadOnly ||
    !hasLiveDetail ||
    !hasNonEmptyIds ||
    isLocallyBlocked
  ) {
    return null;
  }
  if (
    !styleQuery.isPending &&
    (!styleQuery.isError || isStaleOrAbortError) &&
    (!styleQuery.data || styleQuery.data.speakers.length === 0)
  ) {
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
        <View
          accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator accessibilityLabel={t('meetings.detail.speakingStyle.loading')} />
          <Body tone="muted">{t('meetings.detail.speakingStyle.loading')}</Body>
        </View>
      ) : styleQuery.isError && !isStaleOrAbortError ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="assertive">
            <Banner tone="danger">
              <Body tone="danger">
                {t(safeMeetingErrorKey(styleQuery.error.reason ?? 'refused'))}
              </Body>
            </Banner>
          </View>
          <View style={{ alignSelf: 'flex-start' }}>
            <SecondaryButton
              label={t('meetings.prep.retry')}
              busy={retryBusy || styleQuery.isFetching}
              disabled={isReadOnly || accessRevoked || styleQuery.isFetching || retryBusy}
              onPress={() => void handleRetry()}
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
              <View
                accessibilityRole="radiogroup"
                accessibilityLabel={t('meetings.detail.speakingStyle.sortLabel')}
                style={styles.actionsRow}
              >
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
              const cleanSpeaker = sanitizeSpeakingDisplayText(style.speaker);
              const displayName =
                cleanSpeaker || t('meetings.detail.speakingStyle.speakerFallback');
              const safeTalkShare = clampSpeakingUnitShare(talkShare);
              const sharePctInt = Math.round(safeTalkShare * 100);
              const shareWidthPct = `${sharePctInt}%` as const;
              const pctText = formatSpeakingPercent(safeTalkShare, locale);
              const talkClock = formatSpeakingClock(style.seconds);
              const safeFillerShare = clampSpeakingUnitShare(style.fillerShare);
              const fillerPct = formatSpeakingPercent(safeFillerShare, locale);
              const safeWpm = clampSpeakingNonNegInt(style.wordsPerMinute);
              const safeFillerWords = clampSpeakingNonNegInt(style.fillerWords) ?? 0;
              const safeFillerTop = Array.isArray(style.fillerTop)
                ? style.fillerTop.flatMap((entry) => {
                    const word = sanitizeSpeakingDisplayText(entry?.word);
                    const count = clampSpeakingNonNegInt(entry?.count);
                    if (word === '' || count === null || count < 1) return [];
                    return [{ word, count }];
                  })
                : [];
              const stretchClock = formatSpeakingClock(style.longestStretchSeconds);

              return (
                <View
                  key={`${idx}-${displayName}`}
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
                    accessibilityValue={{ min: 0, max: 100, now: sharePctInt }}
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
                        safeWpm === null
                          ? t('meetings.detail.speakingStyle.paceNone')
                          : t('meetings.detail.speakingStyle.paceValue', {
                              wpm: String(safeWpm),
                            })
                      }`}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.fillersLabel')}: ${t(
                        'meetings.detail.speakingStyle.fillersValue',
                        {
                          count: String(safeFillerWords),
                          pct: fillerPct,
                        },
                      )}`}
                    </Text>
                    <Text style={[styles.meta, { color: palette.muted }]}>
                      {`${t('meetings.detail.speakingStyle.topFillersLabel')}: ${
                        safeFillerTop.length === 0
                          ? t('meetings.detail.speakingStyle.topFillersNone')
                          : safeFillerTop.map((f) => `${f.word} x${f.count}`).join(', ')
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
              busy={shareBusyMode === 'copy'}
              disabled={shareBusy || isReadOnly || accessRevoked}
              onPress={() => void handleCopyOrShare('copy')}
            />
            <SecondaryButton
              label={t('meetings.detail.speakingStyle.shareButton')}
              busy={shareBusyMode === 'share'}
              disabled={shareBusy || isReadOnly || accessRevoked}
              onPress={() => void handleCopyOrShare('share')}
            />
          </View>

          {shareFeedback ? (
            <View
              accessibilityLiveRegion={shareFeedback.tone === 'danger' ? 'assertive' : 'polite'}
              {...(shareFeedback.tone === 'danger' ? { accessibilityRole: 'alert' as const } : {})}
            >
              <Banner tone={shareFeedback.tone === 'danger' ? 'danger' : 'info'}>
                <Body tone={shareFeedback.tone === 'danger' ? 'danger' : 'normal'}>
                  {shareFeedback.text}
                </Body>
              </Banner>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
