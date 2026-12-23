// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi về cuộc họp này" (#4815; Workbench #9875): the question box of one meeting's page. It is the box above the meetings list (meeting-ask.tsx, A3 #3161) limited to this meeting: the member's own Vy answers from
// the transcript lines of THIS meeting that the member reads (the same row security, so a reader sees only the published lines), every sentence carries the time of the line it rests on and a click
// takes the transcript there. Code checked each sentence before it got here; this screen shows what the server kept, and the answer lives only in this component's state. With Vy unavailable the same
// box lists the lines of this meeting that hold the question's main words, so the core works with AI off.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN, type AskAnswer, type MeetingSearchHit } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { askBlocked, failureKey } from './meeting-ask.tsx';
import { clock } from './meeting-transcript.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import {
  ASK_BUDGET_LOW_PERCENT,
  ASK_COPY_FEEDBACK_MS,
  copyText,
  formatAskAnswerCopy,
  getAskCharCountState,
  getAskStarters,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
} from '../lib/meeting-ask-workbench.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { VyRecipeBar, VyRecipePalette, useVyRecipeScopeKey, useVyRecipes } from './meeting-vy-recipe-palette.tsx';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const ASK_THIS_STARTERS = getAskStarters('meeting');

function isValidStartSeconds(seconds: number): boolean {
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0;
}

// A time that takes the transcript to a line: the visible time is the button's name, and the target is 44 px high on a phone.
function TimeButton({ line, onJump }: { line: MeetingSearchHit; onJump: (seconds: number) => void }) {
  const t = useTranslations('meetings.askThis');
  const seconds = line.startSeconds;
  if (!isValidStartSeconds(seconds)) return null;
  const label = clock(seconds);
  return (
    <button
      type="button"
      className="inline-flex min-h-8 items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted/70 focus-visible:bg-muted/70 max-md:min-h-11"
      aria-label={t('open', { time: label })}
      onClick={() => onJump(seconds)}
      data-testid="ask-this-time"
    >
      {label}
    </button>
  );
}

// The lines the plain search of this meeting found (no model), each with its time.
function PlainLines({ lines, onJump }: { lines: readonly MeetingSearchHit[]; onJump: (seconds: number) => void }) {
  return (
    <ul className="space-y-2" data-testid="ask-this-plain-list">
      {lines.map((line) => (
        <li key={line.segmentId} className="flex flex-wrap items-start gap-2 text-sm">
          <TimeButton line={line} onJump={onJump} />
          <span className="min-w-0 flex-1 break-words">{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

// The answer, from the server's answer alone: the sentences with the times they rest on, or "nothing found" with the plain lines, or the fixed words of a failure with the same lines.
export function AskThisResult({ answer, onJump, question }: { answer: AskAnswer; onJump: (seconds: number) => void; question?: string | null | undefined }) {
  const t = useTranslations('meetings.askThis');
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
    if (
      prevCopyEffectSourceRef.current.answer === answer &&
      prevCopyEffectSourceRef.current.question === question
    ) {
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
    formatDate: f.date,
    formatTime: (seconds) => (isValidStartSeconds(seconds) ? clock(seconds) : ''),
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
      if (copySeqRef.current === seq) {
        copyInFlightRef.current = false;
      }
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

  const safeJump = (seconds: number) => {
    if (!isValidStartSeconds(seconds)) return;
    onJump(seconds);
  };

  if (answer.state === 'answered') {
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="ask-this-answer">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">{ta('answerTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-md:min-h-11"
            disabled={copyPayload === '' || copying}
            onClick={handleCopy}
            data-testid="ask-this-copy"
          >
            {copyState === 'copied' ? t('workbench.copiedAnswer') : t('workbench.copyAnswer')}
          </Button>
        </div>
        <p
          className={copyState === 'idle' ? 'sr-only' : copyState === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
          role="status"
          aria-live="polite"
          data-testid="ask-this-copy-status"
        >
          {copyState === 'copied' ? t('workbench.copiedAnswerStatus') : copyState === 'failed' ? t('workbench.copyAnswerFailed') : ''}
        </p>
        <ol className="space-y-3">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="ask-this-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <div className="flex flex-wrap gap-1">
                {sentence.sources.map((place, sourceIndex) => {
                  if (!Number.isInteger(place) || place < 0 || place >= answer.sources.length) return null;
                  const source = answer.sources[place];
                  return source ? <TimeButton key={`${index}-${place}-${sourceIndex}`} line={source} onJump={safeJump} /> : null;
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
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'ask-this-failed' : 'ask-this-none'}>
      {answer.state === 'failed' ? <ErrorText>{`${ta('failed')} ${ta(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText> : <p className="text-sm font-medium">{t('none')}</p>}
      {answer.hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{ta('noneHits')}</p>
          <PlainLines lines={answer.hits} onJump={safeJump} />
        </>
      )}
    </div>
  );
}

export function MeetingAskThis({
  meetingId,
  hasTranscript,
  onJump,
  recipeScopeKey,
}: {
  meetingId: string;
  hasTranscript: boolean;
  onJump: (seconds: number) => void;
  recipeScopeKey?: string | undefined;
}) {
  const queryClient = useQueryClient();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const inputId = `${baseId}-input`;
  const hintId = `${baseId}-hint`;
  const shortcutHintId = `${baseId}-shortcut-hint`;
  const counterId = `${baseId}-counter`;
  const tooShortId = `${baseId}-too-short`;

  const t = useTranslations('meetings.askThis');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE, enabled: hasTranscript });
  const ai = useAiAvailability('meetings', { enabled: hasTranscript });
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  // The question of a plain search, when Vy cannot be asked.
  const [plain, setPlain] = useState<string | null>(null);
  const [answerState, setAnswerState] = useState<{ meetingId: string; answer: AskAnswer } | null>(null);
  const [askError, setAskError] = useState<{ meetingId: string; error: unknown } | null>(null);
  const [pendingState, setPendingState] = useState<{ meetingId: string; seq: number } | null>(null);
  const [prevMeetingId, setPrevMeetingId] = useState(meetingId);
  const [prevHasTranscript, setPrevHasTranscript] = useState(hasTranscript);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const paletteContainerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const activeMeetingIdRef = useRef(meetingId);
  const activeHasTranscriptRef = useRef(hasTranscript);

  const ask = useMutation({
    mutationFn: async ({ question, meetingId: targetMeetingId }: { question: string; meetingId: string; seq: number }): Promise<AskAnswer> =>
      orpc.meetings.ask.ask.call({ question, meetingId: targetMeetingId }),
    onSuccess: (data, { meetingId: targetMeetingId, seq }) => {
      if (
        !mountedRef.current ||
        reqSeqRef.current !== seq ||
        activeMeetingIdRef.current !== targetMeetingId ||
        !activeHasTranscriptRef.current
      ) {
        return;
      }
      setPendingState(null);
      setAnswerState({ meetingId: targetMeetingId, answer: data });
    },
    onError: (err, { meetingId: targetMeetingId, seq }) => {
      if (
        !mountedRef.current ||
        reqSeqRef.current !== seq ||
        activeMeetingIdRef.current !== targetMeetingId ||
        !activeHasTranscriptRef.current
      ) {
        return;
      }
      setPendingState(null);
      setAskError({ meetingId: targetMeetingId, error: err });
    },
    onSettled: (_data, _err, { meetingId: targetMeetingId, seq }) => {
      if (reqSeqRef.current === seq && activeMeetingIdRef.current === targetMeetingId) {
        inFlightRef.current = false;
      }
      if (
        !mountedRef.current ||
        reqSeqRef.current !== seq ||
        activeMeetingIdRef.current !== targetMeetingId ||
        !activeHasTranscriptRef.current
      ) {
        return;
      }
      setPendingState(null);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
    },
  });
  const { reset: resetAsk } = ask;

  // Reset immediately during render when switching meetings or losing transcript so no frame leaks stale state.
  if (meetingId !== prevMeetingId || hasTranscript !== prevHasTranscript) {
    const meetingChanged = meetingId !== prevMeetingId;
    setPrevMeetingId(meetingId);
    setPrevHasTranscript(hasTranscript);
    if (meetingChanged || !hasTranscript) {
      setText('');
      setTooShort(false);
      setAsked(null);
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setPendingState(null);
    }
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
    const meetingChanged = activeMeetingIdRef.current !== meetingId;
    const transcriptRemoved = activeHasTranscriptRef.current && !hasTranscript;
    activeMeetingIdRef.current = meetingId;
    activeHasTranscriptRef.current = hasTranscript;
    if (!meetingChanged && !transcriptRemoved) return;
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    setText('');
    setTooShort(false);
    setAsked(null);
    setPlain(null);
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
    resetAsk();
  }, [meetingId, hasTranscript, resetAsk]);

  const lines = useQuery({
    ...orpc.meetings.ask.lines.queryOptions({ input: { question: plain ?? '------', meetingId } }),
    enabled: hasTranscript && plain !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const blocked = askBlocked(status.data, ai.status);
  const cost = status.data?.estimate?.cost ?? null;
  const tokens = status.data?.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  const left = ai.percent != null ? Math.max(0, 100 - ai.percent) : null;
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const visibleAnswer = hasTranscript && answerState !== null && answerState.meetingId === meetingId ? answerState.answer : null;
  const visibleError = hasTranscript && askError !== null && askError.meetingId === meetingId ? askError.error : null;
  const isAskPending = hasTranscript && pendingState !== null && pendingState.meetingId === meetingId;

  const handleJump = (seconds: number) => {
    if (!isValidStartSeconds(seconds)) return;
    if (activeMeetingIdRef.current !== meetingId || !activeHasTranscriptRef.current) return;
    onJump(seconds);
  };

  const runQuestion = (rawQuestion: string) => {
    if (!hasTranscript || !status.data || inFlightRef.current || isAskPending) return;
    const question = rawQuestion.trim();
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    const targetMeetingId = meetingId;
    const seq = ++reqSeqRef.current;
    if (blocked === null) {
      inFlightRef.current = true;
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setPendingState({ meetingId: targetMeetingId, seq });
      ask.mutate({ question, meetingId: targetMeetingId, seq });
    } else {
      // Vy cannot be asked: the lines of this meeting that hold the question's main words (no model, nothing to approve).
      ask.reset();
      setPendingState(null);
      setAnswerState(null);
      setAskError(null);
      setPlain(question);
    }
  };

  const derivedScope = useVyRecipeScopeKey({
    queryClient,
    readOrgQueryKey: () => orpc.org.get.queryOptions().queryKey,
    readMeQueryKey: () => orpc.me.get.queryOptions().queryKey,
    fallbackOrgSlug: getCurrentOrg(),
    explicitScopeKey: recipeScopeKey,
  });

  const recipes = useVyRecipes({
    scopeKey: derivedScope.scopeKey,
    provisionalScope: derivedScope.provisional,
    resetKey: `${meetingId}:${hasTranscript ? '1' : '0'}`,
    text,
    disabled: isAskPending,
    containerRef: paletteContainerRef,
    onExecuteRecipe: (resolvedPrompt) => {
      if (inFlightRef.current || isAskPending) return;
      setText(resolvedPrompt);
      runQuestion(resolvedPrompt);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || isAskPending) return;
    const resolved = recipes.resolveSubmitText(text);
    if (resolved !== text) setText(resolved);
    runQuestion(resolved);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    ask.reset();
    setPendingState(null);
    setAnswerState(null);
    setAskError(null);
    setAsked(null);
    setPlain(null);
    setText('');
    setTooShort(false);
    recipes.resetPalette();
    textareaRef.current?.focus();
  };

  const hasContentOrResult =
    text.length > 0 || asked !== null || plain !== null || tooShort || visibleAnswer !== null || visibleError !== null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (recipes.handleTextareaKeyDown(e)) return;
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      if (!inFlightRef.current && !isAskPending) {
        const resolved = recipes.resolveSubmitText(text);
        if (resolved !== text) setText(resolved);
        runQuestion(resolved);
      }
      return;
    }
    if (shouldClearAskOnEscape(e, hasContentOrResult)) {
      e.preventDefault();
      e.stopPropagation();
      clear();
    }
  };

  // A meeting with no transcript has nothing to ask about, and nothing shows before the server has answered.
  if (!hasTranscript || !status.data) return null;
  const describedByParts = [hintId, shortcutHintId];
  if (charCount.visible) describedByParts.push(counterId);
  if (tooShort) describedByParts.push(tooShortId);
  const describedBy = describedByParts.join(' ');

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby={labelId} data-testid="meeting-ask-this">
      <form className="space-y-2" onSubmit={submit}>
        <div className="max-w-2xl space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label id={labelId} htmlFor={inputId}>
              {t('label')}
            </Label>
            {charCount.visible && (
              <span
                id={counterId}
                className={charCount.atLimit ? 'text-xs text-destructive' : charCount.nearLimit ? 'text-xs text-warning' : 'text-xs text-muted-foreground'}
                data-testid="ask-this-counter"
              >
                {t('workbench.charCount', { count: String(charCount.count), max: String(charCount.max) })}
              </span>
            )}
          </div>
          <div ref={paletteContainerRef} className="relative">
            <Textarea
              ref={textareaRef}
              id={inputId}
              data-testid="ask-this-input"
              aria-invalid={tooShort || undefined}
              aria-describedby={describedBy}
              {...recipes.comboboxProps}
              rows={2}
              maxLength={ASK_QUESTION_MAX}
              placeholder={t('placeholder')}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (tooShort) setTooShort(false);
              }}
              onKeyDown={handleKeyDown}
            />
            <VyRecipePalette
              open={recipes.paletteOpen}
              matches={recipes.matches}
              activeIndex={recipes.activeIndex}
              listboxId={recipes.listboxId}
              testIdPrefix="ask-this"
              onHighlight={recipes.setActiveIndex}
              onSelect={recipes.selectPaletteRecipe}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.startersLabel')} data-testid="ask-this-starters">
          <span className="text-xs text-muted-foreground">{t('workbench.startersLabel')}</span>
          {ASK_THIS_STARTERS.map((starter) => (
            <Button
              key={starter.id}
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11"
              disabled={isAskPending}
              onClick={() => {
                if (inFlightRef.current || isAskPending) return;
                const starterQuestion = t(`workbench.${starter.questionKey}`);
                setText(starterQuestion);
                runQuestion(starterQuestion);
              }}
              data-testid={`ask-this-starter-${starter.id}`}
            >
              {t(`workbench.${starter.labelKey}`)}
            </Button>
          ))}
        </div>
        <VyRecipeBar
          allRecipes={recipes.allRecipes}
          customRecipes={recipes.customRecipes}
          disabled={isAskPending}
          managerOpen={recipes.managerOpen}
          storageUnavailable={recipes.storageUnavailable}
          testIdPrefix="ask-this"
          onSelect={recipes.selectRecipe}
          onToggleManager={recipes.toggleManager}
          onAddCustom={recipes.addCustomRecipe}
          onRemoveCustom={recipes.removeCustomRecipe}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" className="max-md:min-h-11" loading={isAskPending || (plain !== null && lines.isFetching)} disabled={isAskPending}>
            {blocked === null ? ta('submit') : t('submitSearch')}
          </Button>
          {(asked !== null || text.length > 0 || tooShort) && (
            <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear} data-testid="ask-this-clear">
              {ta('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="ask-this-blocked">
              {ta(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{ta('estimate', { cost: f.aiAmount(cost) })}</span>}
          {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{ta('estimateTokens', { tokens: f.number(tokens) })}</span>}
          {blocked === null && left !== null && (
            <span className={left <= ASK_BUDGET_LOW_PERCENT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'} data-testid="ask-this-budget">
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
          {t('workbench.shortcutHint')}
        </p>
      </div>
      <div aria-live="polite" className="space-y-2">
        {tooShort && <ErrorText id={tooShortId}>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {isAskPending && <p className="text-xs">{ta('running')}</p>}
        {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
        {visibleAnswer !== null && asked !== null && <AskThisResult answer={visibleAnswer} onJump={handleJump} question={asked} />}
        {plain !== null && asked !== null && (
          <div className="space-y-2" data-testid="ask-this-plain">
            <p className="text-xs text-muted-foreground">{t('plainNote')}</p>
            {lines.error && <ErrorText>{errorMessage(lines.error)}</ErrorText>}
            {lines.data && (lines.data.lines.length === 0 ? <p className="text-sm font-medium">{t('none')}</p> : <PlainLines lines={lines.data.lines} onJump={handleJump} />)}
          </div>
        )}
      </div>
    </section>
  );
}
