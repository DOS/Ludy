// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi Vy về các quyết định" (Meetings #6257, slice 2; Workbench #9875): the grounded ask box above the decision register search form.
// Reuses `orpc.meetings.ask.status` and `useAiAvailability('meetings')`, hides when AI is off or there is no model (the register search below works with AI off),
// renders an accessible `AiActionButton` with status text when forbidden/paused/budget-spent, passes active register scope filters through to `orpc.meetings.decisions.ask`,
// and shows plain-text sentences with `/$slug/meetings/$id` citation chips (44px touch targets on mobile) plus `none`/`failed` plain decision hits fallback.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN, type DecisionAskAnswer, type DecisionRegisterRow } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { askBlocked, failureKey } from './meeting-ask.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, orpc } from '../lib/api.ts';
import { decisionScope, type ScopeFilters } from '../lib/decision-filters.ts';
import {
  ASK_BUDGET_LOW_PERCENT,
  ASK_COPY_FEEDBACK_MS,
  copyText,
  formatDecisionAskAnswerCopy,
  getAskCharCountState,
  getAskStarters,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
} from '../lib/meeting-ask-workbench.ts';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const DECISION_ASK_STARTERS = getAskStarters('decisions');

/**
 * Strips control, bidi, zero-width/format (including ZWJ and variation selectors to block invisible-only
 * prompt smuggling), invisible filler, Unicode tag, and lone UTF-16 surrogate characters, normalizes
 * Vietnamese NFD to NFC, collapses whitespace, and trims.
 */
export function cleanAskQuestion(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFormat =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      (code >= 0x180b && code <= 0x180e) ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2065) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0x1d173 && code <= 0x1d17a) ||
      (code >= 0xe0100 && code <= 0xe01ef);
    const isUnicodeTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFormat && !isUnicodeTag) {
      out += ch;
    }
  }
  return out.replace(/\p{Cf}/gu, '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function validSourceIndices(places: unknown, sourceCount: number): number[] {
  if (!Array.isArray(places) || sourceCount <= 0) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const place of places) {
    if (typeof place !== 'number' || !Number.isInteger(place) || place < 0 || place >= sourceCount) continue;
    if (seen.has(place)) continue;
    seen.add(place);
    out.push(place);
  }
  return out;
}

type AskMutationVars = {
  question: string;
  scope: ReturnType<typeof decisionScope>;
  reqSlug: string;
  reqScopeKey: string;
  seq: number;
};

function DecisionChip({ slug, source }: { slug: string; source: DecisionRegisterRow }) {
  const t = useTranslations('meetings.decisions.ask');
  const f = useFormat();
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id: source.meetingId }}
      className="inline-flex max-w-full items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted/70 focus-visible:bg-muted/70 max-md:min-h-11"
      data-testid="decision-ask-chip"
    >
      <span className="min-w-0 break-words">{t('chip', { title: source.meetingTitle, date: f.date(source.heldAt) })}</span>
    </Link>
  );
}

export function DecisionAskResult({ slug, answer, question }: { slug: string; answer: DecisionAskAnswer; question?: string | null | undefined }) {
  const t = useTranslations('meetings.decisions.ask');
  const td = useTranslations('meetings.decisions');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);
  const [prevCopySource, setPrevCopySource] = useState<{
    slug: string;
    answer: DecisionAskAnswer;
    question: string | null | undefined;
  }>({ slug, answer, question });
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCopyEffectSourceRef = useRef<{
    slug: string;
    answer: DecisionAskAnswer;
    question: string | null | undefined;
  }>({ slug, answer, question });

  if (prevCopySource.slug !== slug || prevCopySource.answer !== answer || prevCopySource.question !== question) {
    setPrevCopySource({ slug, answer, question });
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
      prevCopyEffectSourceRef.current.slug === slug &&
      prevCopyEffectSourceRef.current.answer === answer &&
      prevCopyEffectSourceRef.current.question === question
    ) {
      return;
    }
    prevCopyEffectSourceRef.current = { slug, answer, question };
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
    setCopying(false);
  }, [slug, answer, question]);

  const copyPayload = formatDecisionAskAnswerCopy(answer, { question, formatDate: f.date });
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

  if (answer.state === 'answered') {
    const sources = Array.isArray(answer.sources) ? answer.sources : [];
    const sentences = Array.isArray(answer.sentences) ? answer.sentences : [];
    const droppedCount =
      typeof answer.dropped === 'number' && Number.isFinite(answer.dropped) && answer.dropped > 0
        ? Math.floor(answer.dropped)
        : 0;
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="decision-ask-answer">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">{ta('answerTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-md:min-h-11"
            disabled={copyPayload === '' || copying}
            onClick={handleCopy}
            data-testid="decision-ask-copy"
          >
            {copyState === 'copied' ? t('workbench.copiedAnswer') : t('workbench.copyAnswer')}
          </Button>
        </div>
        <p
          className={copyState === 'idle' ? 'sr-only' : copyState === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
          role="status"
          aria-live="polite"
          data-testid="decision-ask-copy-status"
        >
          {copyState === 'copied' ? t('workbench.copiedAnswerStatus') : copyState === 'failed' ? t('workbench.copyAnswerFailed') : ''}
        </p>
        <ol className="space-y-3">
          {sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="decision-ask-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <div className="flex flex-wrap gap-1">
                {validSourceIndices(sentence.sources, sources.length).map((place) => {
                  const source = sources[place];
                  return source ? <DecisionChip key={`${index}-${place}`} slug={slug} source={source} /> : null;
                })}
              </div>
            </li>
          ))}
        </ol>
        {droppedCount > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(droppedCount) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  const hits = Array.isArray(answer.hits) ? answer.hits : [];
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'decision-ask-failed' : 'decision-ask-none'}>
      {answer.state === 'failed' ? <ErrorText>{`${ta('failed')} ${ta(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText> : <p className="text-sm font-medium">{t('none')}</p>}
      {hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{t('noneHits')}</p>
          <ul className="divide-y rounded-lg border border-border bg-card" data-testid="decision-ask-hits">
            {hits.map((hit, hitIndex) => (
              <li key={`${hit.meetingId}:${hit.position}:${hitIndex}`} className="space-y-1 p-3" data-testid="decision-ask-hit">
                <p className="whitespace-pre-wrap break-words text-sm text-foreground">{hit.text}</p>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <time dateTime={hit.heldOn}>{f.date(hit.heldAt)}</time>
                  <Link
                    to="/$slug/meetings/$id"
                    params={{ slug, id: hit.meetingId }}
                    className="inline-flex min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline md:min-h-0"
                    data-testid="decision-ask-hit-link"
                  >
                    {td('openMinutes', { title: hit.meetingTitle })}
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

export function MeetingDecisionsAsk({ slug, filters }: { slug: string; filters: ScopeFilters }) {
  const queryClient = useQueryClient();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const inputId = `${baseId}-input`;
  const counterId = `${baseId}-counter`;
  const hintId = `${baseId}-hint`;
  const shortcutHintId = `${baseId}-shortcut-hint`;
  const blockedId = `${baseId}-blocked`;
  const tooShortId = `${baseId}-too-short`;
  const dateInvalidId = `${baseId}-date-invalid`;

  const t = useTranslations('meetings.decisions.ask');
  const td = useTranslations('meetings.decisions');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [dateInvalid, setDateInvalid] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const [answerState, setAnswerState] = useState<{ scopeKey: string; answer: DecisionAskAnswer } | null>(null);
  const [askError, setAskError] = useState<{ scopeKey: string; error: unknown } | null>(null);
  const [pendingState, setPendingState] = useState<{ scopeKey: string; seq: number } | null>(null);

  const scope = decisionScope(filters);
  const scopeKey = JSON.stringify([slug, scope]);
  const [prevSlug, setPrevSlug] = useState(slug);
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const askInFlightRef = useRef(false);
  const activeSlugRef = useRef(slug);
  const activeScopeKeyRef = useRef(scopeKey);

  const ask = useMutation({
    mutationFn: async ({ question, scope: reqScope }: AskMutationVars): Promise<DecisionAskAnswer> =>
      orpc.meetings.decisions.ask.call({ question, ...reqScope }),
    onSuccess: (data, { reqScopeKey, seq }) => {
      if (!mountedRef.current || reqSeqRef.current !== seq || activeScopeKeyRef.current !== reqScopeKey) return;
      setPendingState(null);
      setAnswerState({ scopeKey: reqScopeKey, answer: data });
    },
    onError: (err, { reqScopeKey, seq }) => {
      if (!mountedRef.current || reqSeqRef.current !== seq || activeScopeKeyRef.current !== reqScopeKey) return;
      setPendingState(null);
      setAskError({ scopeKey: reqScopeKey, error: err });
    },
    onSettled: (_data, _err, { reqSlug, reqScopeKey, seq }) => {
      if (reqSeqRef.current === seq && activeScopeKeyRef.current === reqScopeKey) {
        askInFlightRef.current = false;
        if (mountedRef.current) {
          setPendingState(null);
        }
      }
      if (mountedRef.current && activeSlugRef.current === reqSlug) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
      }
    },
  });
  const { reset: resetAsk } = ask;

  // The answer is about the org and scope it was asked under (#7572, #10741): switching org clears all input and results,
  // and changing a scope filter clears the previous answer and errors during render so no frame leaks stale state.
  if (slug !== prevSlug || scopeKey !== prevScopeKey) {
    const slugChanged = slug !== prevSlug;
    setPrevSlug(slug);
    setPrevScopeKey(scopeKey);
    if (slugChanged) {
      setText('');
      setTooShort(false);
    }
    setAsked(null);
    setDateInvalid(false);
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      askInFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeSlugRef.current === slug && activeScopeKeyRef.current === scopeKey) return;
    const slugChanged = activeSlugRef.current !== slug;
    activeSlugRef.current = slug;
    activeScopeKeyRef.current = scopeKey;
    reqSeqRef.current += 1;
    askInFlightRef.current = false;
    if (slugChanged) {
      setText('');
      setTooShort(false);
    }
    setAsked(null);
    setDateInvalid(false);
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
    resetAsk();
  }, [slug, scopeKey, resetAsk]);

  const blocked = askBlocked(status.data, ai.status);
  if (!status.data || blocked === 'off' || blocked === 'noModel') return null;

  const rawCost = typeof status.data.estimate?.cost === 'string' ? status.data.estimate.cost.trim() : '';
  const cost = rawCost !== '' ? rawCost : null;
  const rawTokens =
    status.data.estimate &&
    typeof status.data.estimate.inputTokens === 'number' &&
    typeof status.data.estimate.outputTokens === 'number' &&
    Number.isFinite(status.data.estimate.inputTokens) &&
    Number.isFinite(status.data.estimate.outputTokens) &&
    status.data.estimate.inputTokens >= 0 &&
    status.data.estimate.outputTokens >= 0
      ? status.data.estimate.inputTokens + status.data.estimate.outputTokens
      : null;
  const tokens = rawTokens !== null && Number.isFinite(rawTokens) ? Math.round(rawTokens) : null;
  const left =
    typeof ai.percent === 'number' && Number.isFinite(ai.percent)
      ? Math.min(100, Math.max(0, Math.round(100 - ai.percent)))
      : null;
  const hasScope = Object.keys(scope).length > 0;
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const visibleAnswer = answerState !== null && answerState.scopeKey === scopeKey ? answerState.answer : null;
  const visibleError = askError !== null && askError.scopeKey === scopeKey ? askError.error : null;
  const isAskPending = pendingState !== null && pendingState.scopeKey === scopeKey;

  const runQuestion = (rawQuestion: string) => {
    if (blocked !== null || askInFlightRef.current || isAskPending) return;
    const question = cleanAskQuestion(rawQuestion);
    if (Array.from(question).length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    if (filters.from !== '' && filters.to !== '' && filters.from > filters.to) {
      setTooShort(false);
      setDateInvalid(true);
      return;
    }
    askInFlightRef.current = true;
    setTooShort(false);
    setDateInvalid(false);
    setAsked(question);
    const reqSlug = slug;
    const reqScopeKey = scopeKey;
    const reqScope = scope;
    const seq = ++reqSeqRef.current;
    setAnswerState(null);
    setAskError(null);
    setPendingState({ scopeKey: reqScopeKey, seq });
    ask.mutate({ question, scope: reqScope, reqSlug, reqScopeKey, seq });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    runQuestion(text);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    askInFlightRef.current = false;
    ask.reset();
    setPendingState(null);
    setAnswerState(null);
    setAskError(null);
    setAsked(null);
    setText('');
    setTooShort(false);
    setDateInvalid(false);
    textareaRef.current?.focus();
  };

  const hasContentOrResult =
    text.length > 0 || asked !== null || tooShort || dateInvalid || visibleAnswer !== null || visibleError !== null || isAskPending;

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
  if (dateInvalid) describedByParts.push(dateInvalidId);
  const describedBy = describedByParts.join(' ');

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="meeting-decisions-ask">
      <form className="space-y-2" onSubmit={submit}>
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label id={labelId} htmlFor={inputId}>
              {t('label')}
            </Label>
            {charCount.visible && (
              <span
                id={counterId}
                className={charCount.atLimit ? 'text-xs text-destructive' : charCount.nearLimit ? 'text-xs text-warning' : 'text-xs text-muted-foreground'}
                data-testid="decision-ask-counter"
              >
                {t('workbench.charCount', { count: String(charCount.count), max: String(charCount.max) })}
              </span>
            )}
          </div>
          <Textarea
            ref={textareaRef}
            id={inputId}
            data-testid="decision-ask-input"
            aria-invalid={tooShort || dateInvalid || undefined}
            aria-describedby={describedBy}
            rows={2}
            maxLength={ASK_QUESTION_MAX}
            placeholder={t('placeholder')}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (tooShort) setTooShort(false);
              if (dateInvalid) setDateInvalid(false);
            }}
            onKeyDown={handleKeyDown}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.startersLabel')} data-testid="decision-ask-starters">
          <span className="text-xs text-muted-foreground">{t('workbench.startersLabel')}</span>
          {DECISION_ASK_STARTERS.map((starter) => (
            <Button
              key={starter.id}
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11"
              disabled={blocked !== null || isAskPending}
              onClick={() => {
                if (blocked !== null || askInFlightRef.current || isAskPending) return;
                const starterQuestion = t(`workbench.${starter.questionKey}`);
                setText(starterQuestion);
                runQuestion(starterQuestion);
              }}
              data-testid={`decision-ask-starter-${starter.id}`}
            >
              {t(`workbench.${starter.labelKey}`)}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            aiModule="meetings"
            type="submit"
            variant="secondary"
            className="max-md:min-h-11"
            loading={isAskPending}
            disabled={isAskPending}
            blockedReason={blocked !== null ? ta(`blocked.${blocked}`) : null}
            {...(blocked !== null ? { blockedReasonId: blockedId } : {})}
            data-testid="decision-ask-submit"
          >
            {t('submit')}
          </AiActionButton>
          {hasContentOrResult && (
            <Button type="button" variant="ghost" onClick={clear} className="max-md:min-h-11" data-testid="decision-ask-clear">
              {t('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span id={blockedId} className="text-xs text-muted-foreground" role="status" data-testid="decision-ask-blocked">
              {ta(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{ta('estimate', { cost: f.aiAmount(cost) })}</span>}
          {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{ta('estimateTokens', { tokens: f.number(tokens) })}</span>}
          {blocked === null && left !== null && (
            <span className={left <= ASK_BUDGET_LOW_PERCENT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'} data-testid="decision-ask-budget">
              {ta(left <= ASK_BUDGET_LOW_PERCENT ? 'budgetLow' : 'budgetLeft', { left: String(left) })}
            </span>
          )}
        </div>
      </form>
      <div className="space-y-1">
        <p id={hintId} className="text-xs text-muted-foreground">
          {hasScope ? `${t('hint')} ${t('scopedHint')}` : t('hint')}
        </p>
        <p id={shortcutHintId} className="text-xs text-muted-foreground">
          {t('workbench.shortcutHint')}
        </p>
      </div>
      <div aria-live="polite" className="space-y-2">
        {tooShort && <ErrorText id={tooShortId}>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {dateInvalid && <ErrorText id={dateInvalidId}>{td('dateOrder')}</ErrorText>}
        {isAskPending && <p className="text-xs">{t('running')}</p>}
        {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
        {visibleAnswer !== null && asked !== null && <DecisionAskResult slug={slug} answer={visibleAnswer} question={asked} />}
      </div>
    </div>
  );
}
