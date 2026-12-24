// SPDX-License-Identifier: AGPL-3.0-only
// Live Ask Vy mid-call copilot (#12364, ADR-0047, ADR-0049): shown to the recorder during active Web recording.
// Grounds Vy answers exclusively in this meeting's live transcript preview, personal scratchpad/bookmarks, and
// pre-meeting brief via `meetings.ask.ask({ meetingId, question, live: true })`. Falls back automatically to local
// `meetings.ask.lines({ meetingId, question, live: true })` search with zero model call when Vy is off, paused,
// forbidden, or out of budget. Uses Vy (`gm`) exclusively; answers are private and never persisted.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN, COWORKER_ROSTER, type AskAnswer, type MeetingSearchHit } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { askBlocked, failureKey, isAiStatusError, safeBudgetLeft, safeEstimateTokens, safeFormatHeldAt } from './meeting-ask.tsx';
import { clock } from './meeting-transcript.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import {
  ASK_BUDGET_LOW_PERCENT,
  ASK_CLOCK_MAX_SECONDS,
  ASK_COPY_FEEDBACK_MS,
  copyText,
  formatAskAnswerCopy,
  getAskCharCountState,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
} from '../lib/meeting-ask-workbench.ts';
import { resolveQuickTitleLocale } from '../lib/meeting-quick-title.ts';
import { LIVE_ASK_SLASH_PROMPTS, resolveLiveAskSlashPrompt } from '../lib/meeting-record-workbench.ts';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const LIVE_ASK_FALLBACK_ERROR_CODES = new Set(['ASK_OFF', 'VY_NOT_ALLOWED', 'AI_BUDGET_EXHAUSTED', 'AI_STOPPED']);

function shouldFallbackToPlainOnError(err: unknown): boolean {
  if (isAiStatusError(err)) return true;
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && LIVE_ASK_FALLBACK_ERROR_CODES.has(code);
}

const LIVE_SPEAKER_SOURCE_KIND: Readonly<Record<string, 'live' | 'note' | 'brief'>> = Object.freeze({
  'Bản nháp trực tiếp': 'live',
  'Ghi chú của tôi': 'note',
  'Tóm tắt trước họp': 'brief',
});

export type LiveAskSourceKind = 'live' | 'note' | 'brief' | 'other';

/** Maps backend live-ask `speakerLabel` values to compact UI source badge kinds. */
export function liveAskSourceKind(speakerLabel: string | null | undefined): LiveAskSourceKind {
  if (typeof speakerLabel !== 'string') return 'other';
  return Object.hasOwn(LIVE_SPEAKER_SOURCE_KIND, speakerLabel)
    ? (LIVE_SPEAKER_SOURCE_KIND[speakerLabel] as 'live' | 'note' | 'brief')
    : 'other';
}

function safeLiveClock(seconds: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return clock(0);
  return clock(Math.min(ASK_CLOCK_MAX_SECONDS, seconds));
}

function SourceCitationBadge({ source }: { source: MeetingSearchHit }) {
  const t = useTranslations('meetings.liveAsk');
  const kind = liveAskSourceKind(source.speakerLabel);
  const label = kind === 'other' ? source.speakerLabel : t(`sources.${kind}`);
  const time = safeLiveClock(source.startSeconds);
  return (
    <span
      className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground"
      data-testid="live-ask-source-badge"
      data-source-kind={kind}
    >
      <span className="font-mono tabular-nums">[{time}]</span>
      <span className="truncate">{label}</span>
    </span>
  );
}

function LivePlainLines({ lines }: { lines: readonly MeetingSearchHit[] }) {
  return (
    <ul className="space-y-2" data-testid="live-ask-plain-list">
      {lines.map((line) => (
        <li key={line.segmentId} className="flex flex-wrap items-start gap-2 text-sm" data-testid="live-ask-plain-line">
          <SourceCitationBadge source={line} />
          <span className="min-w-0 flex-1 break-words">{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

export function LiveAskResult({
  answer,
  liveNotes,
  question,
}: {
  answer: AskAnswer;
  liveNotes: boolean;
  question?: string | null | undefined;
}) {
  const t = useTranslations('meetings.liveAsk');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);
  const [prevCopySource, setPrevCopySource] = useState<{ answer: AskAnswer; question: string | null | undefined }>({
    answer,
    question,
  });
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCopyEffectSourceRef = useRef<{ answer: AskAnswer; question: string | null | undefined }>({
    answer,
    question,
  });

  if (prevCopySource.answer !== answer || prevCopySource.question !== question) {
    setPrevCopySource({ answer, question });
    setCopyState('idle');
    setCopying(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevCopyEffectSourceRef.current.answer === answer && prevCopyEffectSourceRef.current.question === question) {
      return;
    }
    prevCopyEffectSourceRef.current = { answer, question };
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
    setCopying(false);
  }, [answer, question]);

  const copyPayload = formatAskAnswerCopy(answer, {
    question,
    formatDate: (iso) => safeFormatHeldAt(iso, f.date),
    formatTime: safeLiveClock,
  });

  const handleCopy = () => {
    if (copyPayload === '' || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    setCopying(true);
    const seq = ++copySeqRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const settle = (ok: boolean) => {
      if (copySeqRef.current === seq) copyInFlightRef.current = false;
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      setCopying(false);
      setCopyState(ok ? 'copied' : 'failed');
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && copySeqRef.current === seq) {
          setCopyState('idle');
          copyTimerRef.current = null;
        }
      }, ASK_COPY_FEEDBACK_MS);
    };
    try {
      void Promise.resolve(copyText(copyPayload)).then(settle, () => settle(false));
    } catch {
      settle(false);
    }
  };

  if (answer.state === 'answered') {
    const sources = Array.isArray(answer.sources) ? answer.sources : [];
    const sentences = Array.isArray(answer.sentences) ? answer.sentences : [];
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="live-ask-answer">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">{ta('answerTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            disabled={copyPayload === '' || copying}
            onClick={handleCopy}
            data-testid="live-ask-copy"
          >
            {copyState === 'copied' ? t('copied') : t('copy')}
          </Button>
        </div>
        <p
          className={
            copyState === 'idle'
              ? 'sr-only'
              : copyState === 'failed'
                ? 'text-xs text-destructive'
                : 'text-xs text-muted-foreground'
          }
          role="status"
          aria-live="polite"
          data-testid="live-ask-copy-status"
        >
          {copyState === 'copied' ? t('copiedStatus') : copyState === 'failed' ? t('copyFailed') : ''}
        </p>
        <ol className="space-y-3">
          {sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="live-ask-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <div className="flex flex-wrap gap-1">
                {(Array.isArray(sentence.sources) ? sentence.sources : []).map((place, sourceIndex) => {
                  if (!Number.isInteger(place) || place < 0 || place >= sources.length) return null;
                  const source = sources[place];
                  return source ? <SourceCitationBadge key={`${index}-${place}-${sourceIndex}`} source={source} /> : null;
                })}
              </div>
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{ta('dropped', { count: String(answer.dropped) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }

  const hits = Array.isArray(answer.hits) ? answer.hits : [];
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'live-ask-failed' : 'live-ask-none'}>
      {answer.state === 'failed' ? (
        <ErrorText>{`${ta('failed')} ${ta(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="live-ask-empty-hint">
          {liveNotes ? t('emptyHint') : t('emptyHintNoLive')}
        </p>
      )}
      {hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{ta('noneHits')}</p>
          <LivePlainLines lines={hits} />
        </>
      )}
    </div>
  );
}

export function MeetingLiveAsk({
  meetingId,
  liveNotes,
  onBeforeAsk,
}: {
  meetingId: string;
  liveNotes: boolean;
  onBeforeAsk?: () => Promise<boolean>;
}) {
  const queryClient = useQueryClient();
  const baseId = useId();
  const inputId = `${baseId}-input`;
  const hintId = `${baseId}-hint`;
  const shortcutHintId = `${baseId}-shortcut-hint`;
  const counterId = `${baseId}-counter`;
  const tooShortId = `${baseId}-too-short`;

  const t = useTranslations('meetings.liveAsk');
  const ta = useTranslations('meetings.ask');
  const gm = COWORKER_ROSTER.gm;
  const locale = resolveQuickTitleLocale(useLocale());
  const f = useFormat();

  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const validStatus = status.data && typeof status.data.enabled === 'boolean' ? status.data : undefined;
  const ai = useAiAvailability('meetings', { enabled: validStatus !== undefined });

  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const [plain, setPlain] = useState<string | null>(null);
  const [answerState, setAnswerState] = useState<{ meetingId: string; answer: AskAnswer } | null>(null);
  const [askError, setAskError] = useState<{ meetingId: string; error: unknown } | null>(null);
  const [pendingState, setPendingState] = useState<{ meetingId: string; seq: number } | null>(null);
  const [unsavedNotesWarning, setUnsavedNotesWarning] = useState(false);
  const [prevMeetingId, setPrevMeetingId] = useState(meetingId);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const activeMeetingIdRef = useRef(meetingId);
  const plainRef = useRef<string | null>(plain);
  plainRef.current = plain;

  const invalidateAiStatus = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
  };

  const ask = useMutation({
    mutationFn: async ({ question, meetingId: targetMeetingId }: { question: string; meetingId: string; seq: number }): Promise<AskAnswer> =>
      orpc.meetings.ask.ask.call({ question, meetingId: targetMeetingId, live: true }),
    onSuccess: (data, { meetingId: targetMeetingId, seq }) => {
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) {
        invalidateAiStatus();
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
      setPendingState(null);
      setAnswerState({ meetingId: targetMeetingId, answer: data });
    },
    onError: (err, { question, meetingId: targetMeetingId, seq }) => {
      const fallbackToPlain = shouldFallbackToPlainOnError(err);
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId && fallbackToPlain) {
        invalidateAiStatus();
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
      setPendingState(null);
      if (fallbackToPlain) {
        setAskError(null);
        setAnswerState(null);
        if (plainRef.current === question) {
          void linesRefetchRef.current();
        } else {
          plainRef.current = question;
          setPlain(question);
        }
        return;
      }
      setAskError({ meetingId: targetMeetingId, error: err });
    },
    onSettled: (_data, _err, { meetingId: targetMeetingId, seq }) => {
      if (reqSeqRef.current === seq && activeMeetingIdRef.current === targetMeetingId) {
        inFlightRef.current = false;
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
      setPendingState(null);
    },
  });
  const { reset: resetAsk } = ask;

  if (meetingId !== prevMeetingId) {
    setPrevMeetingId(meetingId);
    setText('');
    setTooShort(false);
    setAsked(null);
    setPlain(null);
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
    setUnsavedNotesWarning(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeMeetingIdRef.current === meetingId) return;
    activeMeetingIdRef.current = meetingId;
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    resetAsk();
  }, [meetingId, resetAsk]);

  const lines = useQuery({
    ...orpc.meetings.ask.lines.queryOptions({ input: { question: plain ?? '------', meetingId, live: true } }),
    enabled: plain !== null,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const linesRefetchRef = useRef(lines.refetch);
  linesRefetchRef.current = lines.refetch;

  if (!validStatus) return null;

  const blocked = askBlocked(validStatus, ai.status);
  const rawCost = typeof validStatus.estimate?.cost === 'string' ? validStatus.estimate.cost.trim() : '';
  const cost = rawCost !== '' ? rawCost : null;
  const tokens = safeEstimateTokens(validStatus.estimate);
  const left = safeBudgetLeft(ai.percent);
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const visibleAnswer = answerState !== null && answerState.meetingId === meetingId ? answerState.answer : null;
  const visibleError = askError !== null && askError.meetingId === meetingId ? askError.error : null;
  const isAskPending = pendingState !== null && pendingState.meetingId === meetingId;

  const runQuestion = (rawInput: string) => {
    if (inFlightRef.current || isAskPending) return;
    const question = resolveLiveAskSlashPrompt(rawInput, locale);
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    setUnsavedNotesWarning(false);
    const targetMeetingId = meetingId;
    const seq = ++reqSeqRef.current;
    const proceed = () => {
      if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
      if (blocked === null) {
        ask.mutate({ question, meetingId: targetMeetingId, seq });
      } else {
        // Vy is off, paused, forbidden, or out of budget: search live transcript + bookmarks + brief locally with zero model call.
        inFlightRef.current = false;
        ask.reset();
        setPendingState(null);
        setAnswerState(null);
        setAskError(null);
        if (plainRef.current === question) {
          void linesRefetchRef.current();
        } else {
          plainRef.current = question;
          setPlain(question);
        }
      }
    };

    if (blocked === null) {
      inFlightRef.current = true;
      plainRef.current = null;
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setPendingState({ meetingId: targetMeetingId, seq });
    } else {
      inFlightRef.current = true;
      setPendingState({ meetingId: targetMeetingId, seq });
    }

    if (!onBeforeAsk) {
      proceed();
      return;
    }
    void Promise.resolve()
      .then(() => onBeforeAsk())
      .then(
        (flushed) => {
          if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
          if (!flushed) setUnsavedNotesWarning(true);
          proceed();
        },
        () => {
          if (!mountedRef.current || reqSeqRef.current !== seq || activeMeetingIdRef.current !== targetMeetingId) return;
          setUnsavedNotesWarning(true);
          proceed();
        },
      );
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    runQuestion(text);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    ask.reset();
    setPendingState(null);
    setAnswerState(null);
    setAskError(null);
    setAsked(null);
    plainRef.current = null;
    setPlain(null);
    setText('');
    setTooShort(false);
    setUnsavedNotesWarning(false);
    textareaRef.current?.focus();
  };

  const hasContentOrResult =
    text.length > 0 || asked !== null || plain !== null || tooShort || visibleAnswer !== null || visibleError !== null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      runQuestion(text);
      return;
    }
    if (shouldClearAskOnEscape(e, hasContentOrResult)) {
      e.preventDefault();
      e.stopPropagation();
      clear();
    }
  };

  const describedByParts = [hintId, shortcutHintId];
  if (charCount.visible) describedByParts.push(counterId);
  if (tooShort) describedByParts.push(tooShortId);
  const describedBy = describedByParts.join(' ');

  return (
    <Card data-testid="meeting-live-ask">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">
            {t('title', { gm })}
          </CardTitle>
          <Badge variant="outline" data-testid="live-ask-mode-badge">
            {liveNotes ? t('groundingLive') : t('groundingNotesOnly')}
          </Badge>
        </div>
        <CardDescription className="text-xs text-muted-foreground">
          {liveNotes ? t('subtitle', { gm }) : t('subtitleNoLive', { gm })}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <form className="space-y-2.5" onSubmit={submit}>
          <div className="space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={inputId}>
                {t('inputLabel', { gm })}
              </Label>
              {charCount.visible && (
                <span
                  id={counterId}
                  className={
                    charCount.atLimit
                      ? 'text-xs text-destructive'
                      : charCount.nearLimit
                        ? 'text-xs text-warning'
                        : 'text-xs text-muted-foreground'
                  }
                  data-testid="live-ask-counter"
                >
                  {t('charCount', { count: String(charCount.count), max: String(charCount.max) })}
                </span>
              )}
            </div>
            <Textarea
              ref={textareaRef}
              id={inputId}
              data-testid="live-ask-input"
              aria-invalid={tooShort || undefined}
              aria-describedby={describedBy}
              rows={2}
              maxLength={ASK_QUESTION_MAX}
              placeholder={t('placeholder', { gm })}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (tooShort) setTooShort(false);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>

          <div
            className="flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('promptsLabel', { gm })}
            data-testid="live-ask-chips"
          >
            {LIVE_ASK_SLASH_PROMPTS.map((prompt) => (
              <Button
                key={prompt.id}
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 gap-1.5"
                disabled={isAskPending}
                onClick={() => {
                  const resolved = prompt.question[locale];
                  setText(prompt.command);
                  runQuestion(resolved);
                }}
                data-testid={`live-ask-chip-${prompt.id}`}
              >
                <span className="font-mono text-xs text-muted-foreground">{prompt.command}</span>
                <span>{prompt.label[locale]}</span>
              </Button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className="min-h-11"
              loading={isAskPending || (plain !== null && lines.isFetching)}
              disabled={isAskPending}
              data-testid="live-ask-submit"
            >
              {blocked === null ? ta('submit') : t('submitSearch')}
            </Button>
            {hasContentOrResult && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11"
                onClick={clear}
                data-testid="live-ask-clear"
              >
                {ta('clear')}
              </Button>
            )}
            {blocked !== null && (
              <span className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="live-ask-blocked">
                {ta(`blocked.${blocked}`)}
              </span>
            )}
            {blocked === null && cost !== null && (
              <span className="text-xs text-muted-foreground" data-testid="live-ask-estimate">
                {ta('estimate', { cost: f.aiAmount(cost) })}
              </span>
            )}
            {blocked === null && cost === null && tokens !== null && (
              <span className="text-xs text-muted-foreground" data-testid="live-ask-estimate">
                {ta('estimateTokens', { tokens: f.number(tokens) })}
              </span>
            )}
            {blocked === null && left !== null && (
              <span
                className={left <= ASK_BUDGET_LOW_PERCENT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'}
                data-testid="live-ask-budget"
              >
                {ta(left <= ASK_BUDGET_LOW_PERCENT ? 'budgetLow' : 'budgetLeft', { left: String(left) })}
              </span>
            )}
          </div>
        </form>

        <div className="space-y-1">
          <p id={hintId} className="text-xs text-muted-foreground">
            {t('hint')}
          </p>
          <p id={shortcutHintId} className="text-xs text-muted-foreground">
            {t('shortcutHint')}
          </p>
        </div>

        <div aria-live="polite" className="space-y-2">
          {tooShort && <ErrorText id={tooShortId}>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
          {unsavedNotesWarning && (
            <p className="text-xs text-warning" role="status" data-testid="live-ask-unsaved-warning">
              {t('unsavedNotesWarning')}
            </p>
          )}
          {isAskPending && (
            <p className="text-xs" role="status" data-testid="live-ask-running">
              {ta('running')}
            </p>
          )}
          {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
          {visibleAnswer !== null && asked !== null && (
            <LiveAskResult answer={visibleAnswer} liveNotes={liveNotes} question={asked} />
          )}
          {plain !== null && asked !== null && (
            <div className="space-y-2" data-testid="live-ask-plain">
              <p className="text-xs text-muted-foreground">{t('plainNote')}</p>
              {lines.error && <ErrorText>{errorMessage(lines.error)}</ErrorText>}
              {lines.data &&
                (lines.data.lines.length === 0 ? (
                  <p className="text-sm text-muted-foreground" data-testid="live-ask-empty-hint">
                    {liveNotes ? t('emptyHint') : t('emptyHintNoLive')}
                  </p>
                ) : (
                  <LivePlainLines lines={lines.data.lines} />
                ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
