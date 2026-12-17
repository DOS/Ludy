// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Ask Vy card scoped to one meeting's readable transcript: status gating, AI-off/budget fallback via meetings.ask.lines, and >=48px citation chips that seek audio or jump to transcript lines (issue #9459, #4889 Slice 3h).

import { useQuery } from '@tanstack/react-query';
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
  onRetryTranscript?: () => void;
  onJumpToCitation: (citation: AskVyCitationTarget) => void;
  onScopeRevoked: () => void;
  onMeetingNotFound: () => void;
}

function CitationChipButton(props: {
  hit: MeetingSearchHit;
  canPlayAudio: boolean;
  onPress: () => void;
}) {
  const { hit, canPlayAudio, onPress } = props;
  const palette = usePalette();
  const timeLabel = formatTranscriptClock(hit.startSeconds) ?? '00:00';
  const speaker =
    cleanSpeakerDisplayName(hit.speakerLabel) || normalizeSpeakerDisplayText(hit.speakerLabel);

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
      {hits.map((hit) => (
        <View
          key={hit.segmentId}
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
                  startSeconds: hit.startSeconds,
                  speakerLabel: hit.speakerLabel,
                })
              }
            />
          </View>
          <Body>{hit.text}</Body>
        </View>
      ))}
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
  const palette = usePalette();
  const client = useMemo(() => clientFor(serverUrl), [serverUrl]);

  const [questionText, setQuestionText] = useState('');
  const [asking, setAsking] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [askAnswer, setAskAnswer] = useState<MeetingAskAnswer | null>(null);
  const [plainLines, setPlainLines] = useState<MeetingAskLines | null>(null);

  const mountedRef = useRef(true);
  const actingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const scopeRef = useRef(`${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`);
  scopeRef.current = `${serverUrl}:${orgSlug}:${userId ?? ''}:${meetingId}`;
  const transcriptSignatureRef = useRef(transcriptSignature);
  transcriptSignatureRef.current = transcriptSignature;
  const prevTranscriptSignatureRef = useRef(transcriptSignature);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function clearAnswersAndInFlight() {
    actingRef.current = false;
    requestSeqRef.current += 1;
    setAsking(false);
    setValidationError(null);
    setSubmitError(null);
    setAskAnswer(null);
    setPlainLines(null);
  }

  function resetConversationState() {
    clearAnswersAndInFlight();
    setQuestionText('');
    onDismissCitationNotice?.();
  }

  useEffect(() => {
    prevTranscriptSignatureRef.current = transcriptSignature;
    resetConversationState();
  }, [serverUrl, orgSlug, userId, meetingId]);

  useEffect(() => {
    const prev = prevTranscriptSignatureRef.current;
    prevTranscriptSignatureRef.current = transcriptSignature;
    if (shouldResetAskVyForTranscriptChange(prev, transcriptSignature)) {
      clearAnswersAndInFlight();
      onDismissCitationNotice?.();
    }
  }, [transcriptSignature]);

  useEffect(() => {
    return session.subscribe(() => {
      const cur = session.state();
      const bound = session.boundUserId();
      const stillValid =
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId);
      if (!stillValid && mountedRef.current) {
        resetConversationState();
      }
    });
  }, [serverUrl, orgSlug, userId]);

  const canRender = role !== 'viewer' && hasTranscript;

  const askStatusQueryKey = useMemo(
    () => ['meetings', 'ask-status', serverUrl, orgSlug, userId ?? '', aiEnabled ? 'ai1' : 'ai0'] as const,
    [serverUrl, orgSlug, userId, aiEnabled],
  );

  const askStatusQuery = useQuery<
    MeetingAskStatus,
    Error & { reason?: MeetingActionFailureReason; retryAfterSeconds?: number | null }
  >({
    queryKey: askStatusQueryKey,
    queryFn: async ({ signal }) => {
      const startEpoch = meetingsCache.epoch();
      const outcome = await loadMeetingAskStatus(
        {
          client,
          isOffline: isReadOnly,
          onKernelError: (err) => void session.reportKernelError(err),
        },
        { role, aiEnabled },
      );

      const cur = session.state();
      const bound = session.boundUserId();
      const stillActive =
        !signal.aborted &&
        cur.status === 'active' &&
        !cur.readOnly &&
        cur.serverUrl === serverUrl &&
        cur.orgSlug === orgSlug &&
        (bound === null || bound === userId) &&
        meetingsCache.epoch() === startEpoch;

      if (!stillActive) {
        throw new Error('stale-session');
      }

      if (!outcome.ok) {
        if (outcome.reason === 'module-disabled' || outcome.reason === 'auth') {
          onScopeRevoked();
        }
        throw Object.assign(new Error(outcome.reason), {
          reason: outcome.reason,
          retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        });
      }

      return outcome.value;
    },
    enabled: canRender && !isReadOnly && aiEnabled,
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
      cur.serverUrl === serverUrl &&
      cur.orgSlug === orgSlug &&
      (bound === null || bound === userId)
    );
  }

  const askStatus = aiEnabled ? (askStatusQuery.data ?? null) : null;
  const statusErrorReason = aiEnabled && askStatusQuery.isError ? (askStatusQuery.error.reason ?? null) : null;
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
    availability.mode === 'vy' && askStatus?.estimate
      ? askStatus.estimate.inputTokens + askStatus.estimate.outputTokens
      : null;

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
    const seq = ++requestSeqRef.current;
    actingRef.current = true;
    setAsking(true);
    setValidationError(null);
    setSubmitError(null);
    setAskAnswer(null);
    setPlainLines(null);
    onDismissCitationNotice?.();

    try {
      if (availability.mode === 'vy') {
        const outcome = await askVyOverMeetingTranscript(
          {
            client,
            isOffline: isReadOnly,
            onKernelError: (err) => void session.reportKernelError(err),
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
            onScopeRevoked();
            return;
          }
          if (outcome.reason === 'not-found') {
            onMeetingNotFound();
            return;
          }
          if (outcome.reason === 'ask-busy' && outcome.retryAfterSeconds) {
            setSubmitError(
              t('meetings.detail.ask.error.busyWait', { seconds: String(outcome.retryAfterSeconds) }),
            );
          } else if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
            setSubmitError(
              t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) }),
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
            onKernelError: (err) => void session.reportKernelError(err),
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
            onScopeRevoked();
            return;
          }
          if (outcome.reason === 'not-found') {
            onMeetingNotFound();
            return;
          }
          if (outcome.reason === 'ask-busy' && outcome.retryAfterSeconds) {
            setSubmitError(
              t('meetings.detail.ask.error.busyWait', { seconds: String(outcome.retryAfterSeconds) }),
            );
          } else if (outcome.reason === 'rate-limited' && outcome.retryAfterSeconds) {
            setSubmitError(
              t('meetings.detail.error.rateLimitedWait', { seconds: String(outcome.retryAfterSeconds) }),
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
    if (asking) return;
    resetConversationState();
  }

  const hasResultOrText =
    questionText.length > 0 ||
    askAnswer !== null ||
    plainLines !== null ||
    validationError !== null ||
    submitError !== null;
  const showVySubmitLabel =
    availability.mode === 'vy' || (aiEnabled && !isReadOnly && askStatusQuery.isPending);

  return (
    <View style={[styles.card, { borderColor: palette.border, backgroundColor: palette.surface }]}>
      <SectionHeading>{t('meetings.detail.ask.heading')}</SectionHeading>

      {isReadOnly ? (
        <Banner tone="warn">
          <Body tone="warning">{t('meetings.detail.ask.status.offline')}</Body>
        </Banner>
      ) : aiEnabled && askStatusQuery.isPending ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <ActivityIndicator accessibilityLabel={t('meetings.detail.ask.checking')} />
          <Body tone="muted">{t('meetings.detail.ask.checking')}</Body>
        </View>
      ) : statusErrorReason ? (
        <View style={{ gap: 8 }}>
          <Banner tone="danger">
            <Body tone="danger">
              {statusErrorReason === 'rate-limited' && askStatusQuery.error?.retryAfterSeconds
                ? t('meetings.detail.error.rateLimitedWait', {
                    seconds: String(askStatusQuery.error.retryAfterSeconds),
                  })
                : t(safeMeetingErrorKey(statusErrorReason))}
            </Body>
          </Banner>
          <SecondaryButton
            label={t('meetings.prep.retry')}
            onPress={() => void askStatusQuery.refetch()}
          />
        </View>
      ) : availability.blockedReason ? (
        <Banner tone="info">
          <Body tone="muted">{t(mapAskBlockedReasonKey(availability.blockedReason))}</Body>
        </Banner>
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
          disabled={isReadOnly || asking || (aiEnabled && askStatusQuery.isPending)}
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
        <Banner tone="danger">
          <Body tone="danger">{validationError}</Body>
        </Banner>
      ) : null}

      {submitError ? (
        <Banner tone="danger">
          <Body tone="danger">{submitError}</Body>
        </Banner>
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
            {askAnswer.sentences.map((sentence, idx) => (
              <View key={`ask-sentence-${idx}`} style={{ gap: 6 }}>
                <Body>{sentence.text}</Body>
                <View style={styles.actionsRow}>
                  {sentence.sources.map((sourceIdx) => {
                    const source = askAnswer.sources[sourceIdx];
                    if (!source) return null;
                    return (
                      <CitationChipButton
                        key={`ask-cite-${idx}-${sourceIdx}-${source.segmentId}`}
                        hit={source}
                        canPlayAudio={canPlayAudio}
                        onPress={() =>
                          onJumpToCitation({
                            segmentId: source.segmentId,
                            startSeconds: source.startSeconds,
                            speakerLabel: source.speakerLabel,
                          })
                        }
                      />
                    );
                  })}
                </View>
              </View>
            ))}
            {askAnswer.dropped > 0 ? (
              <Text style={[styles.meta, { color: palette.muted }]}>
                {t('meetings.detail.ask.dropped', { count: String(askAnswer.dropped) })}
              </Text>
            ) : null}
            <Text style={[styles.meta, { color: palette.muted }]}>
              {t('meetings.detail.ask.answerPrivate')}
            </Text>
          </View>
        ) : (
          <View style={{ gap: 8 }}>
            {askAnswer.state === 'failed' ? (
              <Banner tone="danger">
                <Body tone="danger">{t(mapAskErrorCodeKey(askAnswer.errorCode))}</Body>
              </Banner>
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
          <Banner
            tone={
              citationNotice.kind === 'error'
                ? 'danger'
                : citationNotice.kind === 'offline'
                  ? 'warn'
                  : 'info'
            }
          >
            <Body
              tone={
                citationNotice.kind === 'error'
                  ? 'danger'
                  : citationNotice.kind === 'offline'
                    ? 'warning'
                    : 'muted'
              }
            >
              {citationNotice.kind === 'loading'
                ? t('meetings.detail.ask.citationLoadingTranscript')
                : citationNotice.kind === 'offline'
                  ? t('meetings.detail.ask.citationTranscriptOffline')
                  : citationNotice.kind === 'error'
                    ? t('meetings.detail.ask.citationTranscriptError')
                    : t('meetings.detail.ask.citationTranscriptEmpty')}
            </Body>
          </Banner>
          {(citationNotice.kind === 'error' || citationNotice.kind === 'empty') &&
          !isReadOnly &&
          onRetryTranscript ? (
            <SecondaryButton
              label={t('meetings.detail.ask.reloadTranscript')}
              onPress={onRetryTranscript}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
