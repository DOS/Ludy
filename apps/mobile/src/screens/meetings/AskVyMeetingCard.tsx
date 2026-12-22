// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Ask Vy card scoped to one meeting's readable transcript: status gating, AI-off/budget fallback via meetings.ask.lines, and >=48px citation chips that seek audio or jump to transcript lines (issue #9459, #4889 Slice 3h).

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, TextInput, View } from 'react-native';
import { clientFor, meetingsCache, session, t } from '../../runtime.ts';
import { Banner, Body, PrimaryButton, SecondaryButton, SectionHeading } from '../../ui/parts.tsx';
import { styles, usePalette } from '../../ui/theme.ts';
import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  askVyOverMeetingTranscript,
  loadMeetingAskStatus,
  searchMeetingAskLines,
  type MeetingActionFailureReason,
} from './actions.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  ASK_QUESTION_MAX,
  ASK_QUESTION_MIN,
  cleanSpeakerDisplayName,
  formatAskEstimateCost,
  formatTranscriptClock,
  mapAskBlockedReasonKey,
  mapAskErrorCodeKey,
  normalizeSpeakerDisplayText,
  resolveAskVyAvailability,
  safeMeetingErrorKey,
  shouldResetAskVyForTranscriptChange,
  validateMeetingAskQuestion,
  type MeetingAskAnswer,
  type MeetingAskLines,
  type MeetingAskStatus,
  type MeetingSearchHit,
} from './model.ts';

export interface AskVyCitationTarget {
  segmentId: string;
  startSeconds: number;
  speakerLabel: string;
}

export interface AskVyMeetingCardProps {
  meetingId: string;
  serverUrl: string;
  orgSlug: string;
  userId: string | null;
  role: OrgRole;
  locale: Locale;
  aiEnabled: boolean;
  isReadOnly: boolean;
  hasTranscript: boolean;
  canPlayAudio: boolean;
  transcriptSignature?: string;
  citationNotice?: { kind: 'loading' | 'offline' | 'error' | 'empty' } | null;
  onDismissCitationNotice?: () => void;
  onRetryTranscript?: () => void | Promise<unknown>;
  onJumpToCitation: (citation: AskVyCitationTarget) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

/**
 * Clamps transcript/citation seek seconds to a finite non-negative integer so NaN,
 * Infinity, negative, or fractional timestamps never break audio seek or clock formatting.
 */
export function clampCitationStartSeconds(seconds: unknown): number {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? Math.floor(seconds)
    : 0;
}

/**
 * Hermes-safe speaker display sanitizer: strips BiDi overrides, C0/C1 controls, zero-width
 * characters, and lone UTF-16 surrogates via `hermes-unicode.ts`, then applies speaker
 * length/display normalization.
 */
export function sanitizeAskVySpeakerLabel(raw: unknown): string {
  const scrubbed = sanitizeHermesDisplayLine(raw);
  if (scrubbed.length === 0) return '';
  return sanitizeHermesDisplayLine(
    cleanSpeakerDisplayName(scrubbed) || normalizeSpeakerDisplayText(scrubbed),
  );
}

/**
 * Validates `estimate.inputTokens` and `estimate.outputTokens` as finite non-negative numbers
 * and returns their floored finite integer sum, or `null` when either input is missing or invalid.
 */
export function safeAskEstimateTokens(
  estimate: { inputTokens: unknown; outputTokens: unknown } | null | undefined,
): number | null {
  if (!estimate || typeof estimate !== 'object') return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(outputTokens) ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = inputTokens + outputTokens;
  if (!Number.isFinite(total) || total < 0) {
    return null;
  }
  const floored = Math.floor(total);
  return Object.is(floored, -0) ? 0 : floored;
}

/**
 * Guards `askAnswer.dropped` so only finite positive counts render (floored to integer).
 */
export function safeDroppedSentenceCount(dropped: unknown): number {
  return typeof dropped === 'number' && Number.isFinite(dropped) && dropped > 0
    ? Math.floor(dropped)
    : 0;
}

/**
 * Deduplicates per-sentence citation indices while keeping only finite integers within
 * `[0, sourceCount)` so duplicate or out-of-range indices never create duplicate chips/keys.
 */
export function dedupeSentenceSourceIndices(
  indices: readonly unknown[] | null | undefined,
  sourceCount: number,
): number[] {
  if (!Array.isArray(indices) || !Number.isInteger(sourceCount) || sourceCount <= 0) {
    return [];
  }
  const seen = new Set<number>();
  const out: number[] = [];
  for (const idx of indices) {
    if (
      typeof idx !== 'number' ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= sourceCount
    ) {
      continue;
    }
    const normalized = idx === 0 ? 0 : idx;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function formatRetryAfterSeconds(retryAfterSeconds: unknown): string | null {
  if (
    typeof retryAfterSeconds !== 'number' ||
    !Number.isFinite(retryAfterSeconds) ||
    retryAfterSeconds <= 0
  ) {
    return null;
  }
  const rounded = Math.ceil(retryAfterSeconds);
  return Number.isFinite(rounded) && rounded > 0 ? String(rounded) : null;
}

function CitationChipButton(props: {
  hit: MeetingSearchHit;
  canPlayAudio: boolean;
  onPress: () => void;
}) {
  const { hit, canPlayAudio, onPress } = props;
  const palette = usePalette();
  const clampedStartSeconds = clampCitationStartSeconds(hit.startSeconds);
  const timeLabel = formatTranscriptClock(clampedStartSeconds) ?? '00:00';
  const speaker = sanitizeAskVySpeakerLabel(hit.speakerLabel);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        canPlayAudio
          ? t('meetings.detail.ask.citationSeekAudioA11y', { time: timeLabel, speaker })
          : t('meetings.detail.ask.citationJumpA11y', { time: timeLabel, speaker })
      }
      onPress={onPress}
      style={{
        minHeight: 48,
        minWidth: 48,
        maxWidth: '100%',
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: palette.border,
        backgroundColor: palette.badgeBg,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Text
        style={{
          fontSize: 13,
          fontWeight: '700',
          fontVariant: ['tabular-nums'],
          color: palette.badgeText,
        }}
      >
        {speaker ? `[${timeLabel}] ${speaker}` : `[${timeLabel}]`}
      </Text>
    </Pressable>
  );
}

function PlainHitsList(props: {
  hits: readonly MeetingSearchHit[];
  canPlayAudio: boolean;
  onJumpToCitation: (citation: AskVyCitationTarget) => void;
}) {
  const { hits, canPlayAudio, onJumpToCitation } = props;
  const palette = usePalette();
  if (hits.length === 0) return null;

  return (
    <View style={{ gap: 8 }}>
      <Text style={[styles.meta, { color: palette.muted, fontWeight: '600' }]}>
        {t('meetings.detail.ask.noneHits')}
      </Text>
      {hits.map((hit, index) => {
        const safeText = sanitizeHermesDisplayLine(hit.text);
        const safeStartSeconds = clampCitationStartSeconds(hit.startSeconds);
        const safeSpeakerLabel = sanitizeAskVySpeakerLabel(hit.speakerLabel);
        return (
          <View
            key={`${hit.segmentId}-${index}`}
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
              <CitationChipButton
                hit={hit}
                canPlayAudio={canPlayAudio}
                onPress={() =>
                  onJumpToCitation({
                    segmentId: hit.segmentId,
                    startSeconds: safeStartSeconds,
                    speakerLabel: safeSpeakerLabel,
                  })
                }
              />
            </View>
            {safeText ? <Body>{safeText}</Body> : null}
          </View>
        );
      })}
    </View>
  );
}

export function AskVyMeetingCard(props: AskVyMeetingCardProps) {
  const {
    meetingId,
    serverUrl,
    orgSlug,
    userId,
    role,
    locale,
    aiEnabled,
    isReadOnly,
    hasTranscript,
    canPlayAudio,
    transcriptSignature = 'none',
    citationNotice = null,
    onDismissCitationNotice,
    onRetryTranscript,
    onJumpToCitation,
    onScopeRevoked,
    onMeetingNotFound,
  } = props;
  const queryClient = useQueryClient();
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);
  const currentScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const canRender = role !== 'viewer' && hasTranscript;

  const [questionText, setQuestionText] = useState('');
  const [asking, setAsking] = useState(false);
  const [retryingTranscript, setRetryingTranscript] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [askAnswer, setAskAnswer] = useState<MeetingAskAnswer | null>(null);
  const [plainLines, setPlainLines] = useState<MeetingAskLines | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const retryingStatusRef = useRef(false);
  const retryingTranscriptRef = useRef(false);
  const requestSeqRef = useRef(0);
  const retrySeqRef = useRef(0);
  const retryTranscriptSeqRef = useRef(0);
  const sessionEpochRef = useRef(meetingsCache.epoch());
  const scopeRef = useRef(currentScope);
  const transcriptSignatureRef = useRef(transcriptSignature);
  const prevTranscriptSignatureRef = useRef(transcriptSignature);
  const onScopeRevokedRef = useRef(onScopeRevoked);
  const onMeetingNotFoundRef = useRef(onMeetingNotFound);
  const onDismissCitationNoticeRef = useRef(onDismissCitationNotice);
  const onRetryTranscriptRef = useRef(onRetryTranscript);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      actingRef.current = false;
      retryingStatusRef.current = false;
      retryingTranscriptRef.current = false;
      requestSeqRef.current += 1;
      retrySeqRef.current += 1;
      retryTranscriptSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeRef.current = currentScope;
  }, [currentScope]);

  useEffect(() => {
    transcriptSignatureRef.current = transcriptSignature;
  }, [transcriptSignature]);

  useEffect(() => {
    onScopeRevokedRef.current = onScopeRevoked;
  }, [onScopeRevoked]);

  useEffect(() => {
    onMeetingNotFoundRef.current = onMeetingNotFound;
  }, [onMeetingNotFound]);

  useEffect(() => {
    onDismissCitationNoticeRef.current = onDismissCitationNotice;
  }, [onDismissCitationNotice]);

  useEffect(() => {
    onRetryTranscriptRef.current = onRetryTranscript;
  }, [onRetryTranscript]);

  const askStatusQueryKey = useMemo(
    () => ['meetings', 'ask-status', serverUrl, orgSlug, userId ?? '', aiEnabled ? 'ai1' : 'ai0'] as const,
    [serverUrl, orgSlug, userId, aiEnabled],
  );

  function clearAnswersAndInFlight() {
    actingRef.current = false;
    retryingStatusRef.current = false;
    retryingTranscriptRef.current = false;
    requestSeqRef.current += 1;
    retrySeqRef.current += 1;
    retryTranscriptSeqRef.current += 1;
    setAsking(false);
    setRetryingTranscript(false);
    setValidationError(null);
    setSubmitError(null);
    setAskAnswer(null);
    setPlainLines(null);
  }

  function resetConversationState() {
    clearAnswersAndInFlight();
    setQuestionText('');
    onDismissCitationNoticeRef.current?.();
  }

  useEffect(() => {
    prevTranscriptSignatureRef.current = transcriptSignatureRef.current;
    sessionEpochRef.current = meetingsCache.epoch();
    resetConversationState();
  }, [serverUrl, orgSlug, userId, meetingId]);

  // Purge askStatusQueryKey on unmount and on scope/key change cleanup so prior org/user
  // AI budget estimates never linger in React Query cache (#11446).
  useEffect(() => {
    return () => {
      queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
    };
  }, [askStatusQueryKey, meetingId, queryClient]);

  useEffect(() => {
    const prev = prevTranscriptSignatureRef.current;
    prevTranscriptSignatureRef.current = transcriptSignature;
    if (shouldResetAskVyForTranscriptChange(prev, transcriptSignature)) {
      clearAnswersAndInFlight();
      onDismissCitationNoticeRef.current?.();
    }
  }, [transcriptSignature]);

  useEffect(() => {
    if (!canRender) {
      resetConversationState();
      queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
    }
  }, [canRender, askStatusQueryKey, queryClient]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const sameTenantAndEpoch =
        cur.status === 'active' &&
        serverUrl.trim().length > 0 &&
        orgSlug.trim().length > 0 &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        userId !== null &&
        userId.trim().length > 0 &&
        bound === userId &&
        meetingsCache.epoch() === sessionEpochRef.current;
      if (!sameTenantAndEpoch) {
        sessionEpochRef.current = meetingsCache.epoch();
        queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
        if (mountedRef.current) {
          resetConversationState();
        }
        return;
      }
      if (cur.readOnly) {
        // Legitimate offline read-only transition for the same tenant/user/epoch: cancel in-flight
        // online locks without wiping already-rendered answers or typed questions (#11446).
        if (actingRef.current || retryingStatusRef.current || retryingTranscriptRef.current) {
          actingRef.current = false;
          retryingStatusRef.current = false;
          retryingTranscriptRef.current = false;
          requestSeqRef.current += 1;
          retrySeqRef.current += 1;
          retryTranscriptSeqRef.current += 1;
          if (mountedRef.current) {
            setAsking(false);
            setRetryingTranscript(false);
          }
        }
      }
    });
  }, [serverUrl, orgSlug, userId, askStatusQueryKey, queryClient]);

  const currentSession = session.state();
  const currentBoundUserId = session.boundUserId();
  const hasStrictOnlineBinding =
    currentSession.status === 'active' &&
    !currentSession.readOnly &&
    serverUrl.trim().length > 0 &&
    orgSlug.trim().length > 0 &&
    currentSession.serverUrl === serverUrl &&
    currentSession.orgSlug === orgSlug &&
    userId !== null &&
    userId.trim().length > 0 &&
    currentBoundUserId === userId;

  const askStatusQuery = useQuery<
    MeetingAskStatus,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }
  >({
    queryKey: askStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const startScope = currentScope;
      const isStatusSessionActive = (): boolean => {
        const cur = session.state();
        const bound = session.boundUserId();
        return (
          !signal.aborted &&
          scopeRef.current === startScope &&
          cur.status === 'active' &&
          !cur.readOnly &&
          serverUrl.trim().length > 0 &&
          orgSlug.trim().length > 0 &&
          cur.serverUrl === serverUrl &&
          cur.orgSlug === orgSlug &&
          userId !== null &&
          userId.trim().length > 0 &&
          bound === userId &&
          meetingsCache.epoch() === startEpoch
        );
      };

      if (!mountedRef.current || !isStatusSessionActive()) {
        throw new Error('stale-session');
      }

      const outcome = await loadMeetingAskStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => {
            if (mountedRef.current && isStatusSessionActive()) {
              void session.reportKernelError(err);
            }
          },
        },
        { role, aiEnabled },
      );

      const stillActive = mountedRef.current && isStatusSessionActive();

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (
          mountedRef.current &&
          (outcome.reason === 'module-disabled' || outcome.reason === 'auth')
        ) {
          onScopeRevokedRef.current();
        }
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canRender && !isReadOnly && aiEnabled && userId !== null && hasStrictOnlineBinding,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  if (!canRender) {
    return null;
  }

  function isSameTenantEpoch(activeScope: string, startEpoch: number): boolean {
    const cur = session.state();
    const bound = session.boundUserId();
    return (
      mountedRef.current &&
      scopeRef.current === activeScope &&
      meetingsCache.epoch() === startEpoch &&
      cur.status === 'active' &&
      !cur.readOnly &&
      serverUrl.trim().length > 0 &&
      orgSlug.trim().length > 0 &&
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      userId !== null &&
      userId.trim().length > 0 &&
      bound === userId
    );
  }

  const askStatus = aiEnabled && hasStrictOnlineBinding ? (askStatusQuery.data ?? null) : null;
  const statusErrorReason =
    aiEnabled && hasStrictOnlineBinding && askStatusQuery.isError
      ? (askStatusQuery.error.reason ?? null)
      : null;
  const availability = resolveAskVyAvailability({
    aiEnabled,
    isReadOnly,
    status: askStatus,
  });

  const estimateCostText =
    availability.mode === 'vy'
      ? formatAskEstimateCost(askStatus?.estimate?.cost ?? null, locale)
      : null;
  const estimateTokens =
    availability.mode === 'vy' ? safeAskEstimateTokens(askStatus?.estimate) : null;

  async function handleSubmit() {
    if (!mountedRef.current || actingRef.current || isReadOnly || role === 'viewer') return;

    const validated = validateMeetingAskQuestion(questionText);
    if (!validated.ok) {
      if (validated.reason === 'empty') {
        setValidationError(t('meetings.detail.ask.validation.empty'));
      } else if (validated.reason === 'too-short') {
        setValidationError(t('meetings.detail.ask.validation.tooShort', { min: String(ASK_QUESTION_MIN) }));
      } else {
        setValidationError(t('meetings.detail.ask.validation.tooLong', { max: String(ASK_QUESTION_MAX) }));
      }
      return;
    }

    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    const startTranscriptSignature = transcriptSignatureRef.current;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
      resetConversationState();
      return;
    }
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setAsking(true);
    setValidationError(null);
    setSubmitError(null);
    setAskAnswer(null);
    setPlainLines(null);
    onDismissCitationNoticeRef.current?.();

    try {
      if (availability.mode === 'vy') {
        const outcome = await askVyOverMeetingTranscript(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
                void session.reportKernelError(err);
              }
            },
          },
          {
            meetingId,
            question: validated.question,
            role,
            aiEnabled,
          },
        );

        if (
          !isSameTenantEpoch(activeScope, startEpoch) ||
          requestSeqRef.current !== seq ||
          shouldResetAskVyForTranscriptChange(startTranscriptSignature, transcriptSignatureRef.current)
        ) {
          return;
        }

        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            onScopeRevokedRef.current();
            return;
          }
          if (outcome.reason === 'not-found') {
            onMeetingNotFoundRef.current();
            return;
          }
          const retrySeconds = formatRetryAfterSeconds(outcome.retryAfterSeconds);
          if (outcome.reason === 'ask-busy' && retrySeconds !== null) {
            setSubmitError(
              t('meetings.detail.ask.error.busyWait', { seconds: retrySeconds }),
            );
          } else if (outcome.reason === 'rate-limited' && retrySeconds !== null) {
            setSubmitError(
              t('meetings.detail.error.rateLimitedWait', { seconds: retrySeconds }),
            );
          } else {
            setSubmitError(t(safeMeetingErrorKey(outcome.reason)));
          }
          if (
            outcome.reason === 'ask-off' ||
            outcome.reason === 'ai-budget' ||
            outcome.reason === 'ai-stopped' ||
            outcome.reason === 'vy-not-allowed'
          ) {
            void askStatusQuery.refetch();
          }
          return;
        }

        if (
          outcome.value.state === 'failed' &&
          (outcome.value.errorCode === 'AI_BUDGET_EXHAUSTED' ||
            outcome.value.errorCode === 'AI_STOPPED')
        ) {
          void askStatusQuery.refetch();
        }
        setAskAnswer(outcome.value);
      } else {
        const outcome = await searchMeetingAskLines(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => {
              if (isSameTenantEpoch(activeScope, startEpoch) && requestSeqRef.current === seq) {
                void session.reportKernelError(err);
              }
            },
          },
          {
            meetingId,
            question: validated.question,
            role,
          },
        );

        if (
          !isSameTenantEpoch(activeScope, startEpoch) ||
          requestSeqRef.current !== seq ||
          shouldResetAskVyForTranscriptChange(startTranscriptSignature, transcriptSignatureRef.current)
        ) {
          return;
        }

        if (!outcome.ok) {
          if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
            onScopeRevokedRef.current();
            return;
          }
          if (outcome.reason === 'not-found') {
            onMeetingNotFoundRef.current();
            return;
          }
          const retrySeconds = formatRetryAfterSeconds(outcome.retryAfterSeconds);
          if (outcome.reason === 'ask-busy' && retrySeconds !== null) {
            setSubmitError(
              t('meetings.detail.ask.error.busyWait', { seconds: retrySeconds }),
            );
          } else if (outcome.reason === 'rate-limited' && retrySeconds !== null) {
            setSubmitError(
              t('meetings.detail.error.rateLimitedWait', { seconds: retrySeconds }),
            );
          } else {
            setSubmitError(t(safeMeetingErrorKey(outcome.reason)));
          }
          return;
        }

        setPlainLines(outcome.value);
      }
    } finally {
      if (scopeRef.current === activeScope && requestSeqRef.current === seq) {
        actingRef.current = false;
        if (mountedRef.current) {
          setAsking(false);
        }
      }
    }
  }

  function handleClear() {
    if (actingRef.current || asking) return;
    resetConversationState();
  }

  async function handleRetryStatus() {
    if (
      !mountedRef.current ||
      retryingStatusRef.current ||
      askStatusQuery.isFetching ||
      actingRef.current ||
      asking ||
      isReadOnly
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
      resetConversationState();
      return;
    }
    const retrySeq = ++retrySeqRef.current;
    retryingStatusRef.current = true;
    try {
      await askStatusQuery.refetch();
    } finally {
      if (retrySeqRef.current === retrySeq) {
        retryingStatusRef.current = false;
      }
    }
  }

  function handleRetryTranscript() {
    const retryFn = onRetryTranscriptRef.current;
    if (
      !mountedRef.current ||
      retryingTranscriptRef.current ||
      actingRef.current ||
      asking ||
      isReadOnly ||
      !retryFn
    ) {
      return;
    }
    const startEpoch = meetingsCache.epoch();
    const activeScope = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
    if (!isSameTenantEpoch(activeScope, startEpoch)) {
      queryClient.removeQueries({ queryKey: askStatusQueryKey, exact: true });
      resetConversationState();
      return;
    }
    const seq = ++retryTranscriptSeqRef.current;
    retryingTranscriptRef.current = true;
    setRetryingTranscript(true);

    let result: unknown;
    try {
      result = retryFn();
    } catch {
      if (scopeRef.current === activeScope && retryTranscriptSeqRef.current === seq) {
        retryingTranscriptRef.current = false;
        if (mountedRef.current) {
          setRetryingTranscript(false);
        }
      }
      return;
    }

    void Promise.resolve(result)
      .catch(() => undefined)
      .finally(() => {
        if (scopeRef.current === activeScope && retryTranscriptSeqRef.current === seq) {
          retryingTranscriptRef.current = false;
          if (mountedRef.current) {
            setRetryingTranscript(false);
          }
        }
      });
  }

  const hasResultOrText =
    questionText.length > 0 ||
    askAnswer !== null ||
    plainLines !== null ||
    validationError !== null ||
    submitError !== null;
  const isStatusChecking =
    aiEnabled && !isReadOnly && userId !== null && hasStrictOnlineBinding && askStatusQuery.isPending;
  const showVySubmitLabel = availability.mode === 'vy' || isStatusChecking;
  const statusRetrySeconds = formatRetryAfterSeconds(askStatusQuery.error?.retryAfterSeconds);
  const droppedCount = askAnswer ? safeDroppedSentenceCount(askAnswer.dropped) : 0;

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.detail.ask.heading')}</SectionHeading>

      {isReadOnly ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Banner tone="warn" accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Body tone="warning">{t('meetings.detail.ask.status.offline')}</Body>
          </Banner>
        </View>
      ) : isStatusChecking ? (
        <View
          role="status"
          accessibilityLiveRegion="polite"
          style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}
        >
          <ActivityIndicator accessibilityLabel={t('meetings.detail.ask.checking')} />
          <Body tone="muted">{t('meetings.detail.ask.checking')}</Body>
        </View>
      ) : statusErrorReason ? (
        <View style={{ gap: 8 }}>
          <View accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Body tone="danger">
                {statusErrorReason === 'rate-limited' && statusRetrySeconds !== null
                  ? t('meetings.detail.error.rateLimitedWait', {
                      seconds: statusRetrySeconds,
                    })
                  : t(safeMeetingErrorKey(statusErrorReason))}
              </Body>
            </Banner>
          </View>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            busy={askStatusQuery.isFetching || asking}
            disabled={askStatusQuery.isFetching || asking}
            onPress={() => void handleRetryStatus()}
          />
        </View>
      ) : availability.blockedReason ? (
        <View role="status" accessibilityLiveRegion="polite">
          <Banner tone="info" accessibilityRole="summary" accessibilityLiveRegion="polite">
            <Body tone="muted">{t(mapAskBlockedReasonKey(availability.blockedReason))}</Body>
          </Banner>
        </View>
      ) : null}

      <TextInput
        accessibilityLabel={t('meetings.detail.ask.inputA11y')}
        value={questionText}
        onChangeText={(next) => {
          setQuestionText(next);
          if (validationError) setValidationError(null);
          if (submitError) setSubmitError(null);
        }}
        multiline
        numberOfLines={2}
        maxLength={ASK_QUESTION_MAX}
        placeholder={t('meetings.detail.ask.placeholder')}
        placeholderTextColor={palette.muted}
        textAlignVertical="top"
        editable={!asking && !isReadOnly}
        style={[
          styles.input,
          {
            minHeight: 72,
            borderColor: palette.border,
            color: palette.text,
            backgroundColor: palette.background,
          },
        ]}
      />

      <Body tone="muted">
        {availability.mode === 'vy'
          ? t('meetings.detail.ask.hint')
          : t('meetings.detail.ask.plainNote')}
      </Body>

      {estimateCostText ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.ask.estimate', { cost: estimateCostText })}
        </Text>
      ) : estimateTokens !== null && estimateTokens > 0 ? (
        <Text style={[styles.meta, { color: palette.muted }]}>
          {t('meetings.detail.ask.estimateTokens', { tokens: String(estimateTokens) })}
        </Text>
      ) : null}

      <View style={styles.actionsRow}>
        <PrimaryButton
          label={
            asking
              ? showVySubmitLabel
                ? t('meetings.detail.ask.asking')
                : t('meetings.detail.ask.searchingPlain')
              : showVySubmitLabel
                ? t('meetings.detail.ask.submitVy')
                : t('meetings.detail.ask.submitPlain')
          }
          busy={asking}
          disabled={isReadOnly || userId === null || !hasStrictOnlineBinding || asking || isStatusChecking}
          onPress={() => void handleSubmit()}
        />
        {hasResultOrText ? (
          <SecondaryButton
            label={t('meetings.detail.ask.clear')}
            accessibilityLabel={t('meetings.detail.ask.clearA11y')}
            disabled={asking}
            onPress={handleClear}
          />
        ) : null}
      </View>

      {validationError ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Body tone="danger">{validationError}</Body>
          </Banner>
        </View>
      ) : null}

      {submitError ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="polite">
          <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
            <Body tone="danger">{submitError}</Body>
          </Banner>
        </View>
      ) : null}

      {askAnswer ? (
        askAnswer.state === 'answered' ? (
          <View
            style={[
              styles.card,
              {
                padding: 12,
                borderColor: palette.border,
                backgroundColor: palette.background,
                gap: 10,
              },
            ]}
          >
            <Text style={[styles.meta, { color: palette.text, fontWeight: '700' }]}>
              {t('meetings.detail.ask.answerTitle')}
            </Text>
            {askAnswer.sentences.map((sentence, idx) => {
              const safeSentenceText = sanitizeHermesDisplayLine(sentence.text);
              const validSourceIndices = dedupeSentenceSourceIndices(
                sentence.sources,
                askAnswer.sources.length,
              );
              if (!safeSentenceText && validSourceIndices.length === 0) return null;
              return (
                <View key={`ask-sentence-${idx}`} style={{ gap: 6 }}>
                  {safeSentenceText ? <Body>{safeSentenceText}</Body> : null}
                  {validSourceIndices.length > 0 ? (
                    <View style={styles.actionsRow}>
                      {validSourceIndices.map((sourceIdx) => {
                        const source = askAnswer.sources[sourceIdx];
                        if (!source) return null;
                        const safeStartSeconds = clampCitationStartSeconds(source.startSeconds);
                        const safeSpeakerLabel = sanitizeAskVySpeakerLabel(source.speakerLabel);
                        return (
                          <CitationChipButton
                            key={`ask-cite-${idx}-${sourceIdx}-${source.segmentId}`}
                            hit={source}
                            canPlayAudio={canPlayAudio}
                            onPress={() =>
                              onJumpToCitation({
                                segmentId: source.segmentId,
                                startSeconds: safeStartSeconds,
                                speakerLabel: safeSpeakerLabel,
                              })
                            }
                          />
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              );
            })}
            {droppedCount > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('meetings.detail.ask.dropped', { count: String(droppedCount) })}
              </Text>
            ) : null}
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('meetings.detail.ask.answerPrivate')}
            </Text>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {askAnswer.state === 'failed' ? (
              <View accessibilityRole="alert" accessibilityLiveRegion="polite">
                <Banner tone="danger" accessibilityRole="alert" accessibilityLiveRegion="polite">
                  <Body tone="danger">{t(mapAskErrorCodeKey(askAnswer.errorCode))}</Body>
                </Banner>
              </View>
            ) : (
              <Body tone="muted">{t('meetings.detail.ask.none')}</Body>
            )}
            <PlainHitsList
              hits={askAnswer.hits}
              canPlayAudio={canPlayAudio}
              onJumpToCitation={onJumpToCitation}
            />
          </View>
        )
      ) : null}

      {plainLines ? (
        plainLines.lines.length === 0 ? (
          <Body tone="muted">{t('meetings.detail.ask.none')}</Body>
        ) : (
          <PlainHitsList
            hits={plainLines.lines}
            canPlayAudio={canPlayAudio}
            onJumpToCitation={onJumpToCitation}
          />
        )
      ) : null}

      {citationNotice ? (
        <View style={{ gap: 8 }}>
          {citationNotice.kind === 'error' || citationNotice.kind === 'offline' ? (
            <View accessibilityRole="alert" accessibilityLiveRegion="polite">
              <Banner
                tone={citationNotice.kind === 'error' ? 'danger' : 'warn'}
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
              >
                <Body tone={citationNotice.kind === 'error' ? 'danger' : 'warning'}>
                  {citationNotice.kind === 'offline'
                    ? t('meetings.detail.ask.citationTranscriptOffline')
                    : t('meetings.detail.ask.citationTranscriptError')}
                </Body>
              </Banner>
            </View>
          ) : (
            <View role="status" accessibilityLiveRegion="polite">
              <Banner tone="info" accessibilityRole="summary" accessibilityLiveRegion="polite">
                <Body tone="muted">
                  {citationNotice.kind === 'loading'
                    ? t('meetings.detail.ask.citationLoadingTranscript')
                    : t('meetings.detail.ask.citationTranscriptEmpty')}
                </Body>
              </Banner>
            </View>
          )}
          {(citationNotice.kind === 'error' || citationNotice.kind === 'empty') &&
          !isReadOnly &&
          onRetryTranscript ? (
            <SecondaryButton
              label={t('meetings.detail.ask.reloadTranscript')}
              busy={retryingTranscript}
              disabled={asking || retryingTranscript}
              onPress={handleRetryTranscript}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
