// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi về các cuộc họp" (Meetings A3, #3161; Workbench #9875): a box above the meetings list. The member types a question; their own Vy answers from the transcript lines the member's own search finds (the
// meetings they read only, at most 40 lines from 8 meetings), and every sentence carries a chip that opens the transcript at the line it rests on. Code checked each sentence before it got
// here (a citation must be a line that was sent, a quote must be in its line, a figure must be written in it); this screen only shows what the server kept. The answer is the member's alone
// and is never stored: it lives in this component's state until the member clears it or leaves. With Vy unavailable (no model, paused, budget spent, no right to work with Vy) the same box
// searches the transcripts for the question's main words and shows the plain hit list, so the core works with AI off.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN, ASK_WINDOWS, askKeywords, type AskAnswer, type AskStatus, type AskWindow, type MeetingSearchHit } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { clock } from './meeting-transcript.tsx';
import { SearchResults } from './meeting-search.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useAiAvailability, type AiAvailabilityStatus } from '../lib/ai-availability.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  ASK_BUDGET_LOW_PERCENT,
  ASK_CLOCK_MAX_SECONDS,
  ASK_COPY_FEEDBACK_MS,
  copyText,
  defaultFormatDate,
  formatAskAnswerCopy,
  getAskCharCountState,
  getAskStarters,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
} from '../lib/meeting-ask-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'ASK_TIMEOUT', 'ASK_FAILED', 'ASK_UNPARSABLE', 'ASK_TOO_LONG', 'ASK_NOTHING', 'ASK_BUSY'] as const;
const ASK_STARTERS = getAskStarters('all');
// Control and format characters (zero-width, bidi, BOM) and lone surrogates; tab, line feed and carriage return stay (#10820).
// ZWJ is a format character too, so an emoji sequence splits into its parts; harmless for a question.
const INVISIBLE_CHARS = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Cs}]/gu;

/** The question as it is checked and sent: invisible characters removed, Vietnamese NFD composed to NFC, outer spaces trimmed (#10820). */
export function cleanAskQuestion(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(INVISIBLE_CHARS, '').normalize('NFC').trim();
}

/** A finite, non-negative count, else null (#10820): corrupt telemetry never reads "NaN" or a negative number. */
function finiteCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The share of the AI budget left, clamped to [0, 100] and rounded, or null when the meter has no finite percent (#10820). */
export function budgetLeftPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return Math.round(Math.min(100, Math.max(0, 100 - percent)));
}

/** The valid, distinct places of a sentence's sources inside `count` sources (#10820): no duplicate chips, no negative or prototype lookups. */
export function citedPlaces(places: readonly unknown[] | null | undefined, count: number): number[] {
  if (!Array.isArray(places)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const place of places) {
    if (typeof place !== 'number' || !Number.isInteger(place) || place < 0 || place >= count || seen.has(place)) continue;
    seen.add(place);
    out.push(place);
  }
  return out;
}

// Why the question cannot go to Vy now, as a key under `meetings.ask.blocked`, or null when it can. The status is the server's (the switch, the member's right to work with Vy, a kill
// switch, a spent budget of the org or the meetings module); the availability is the org's own meter (off: no model on this system; budgetStop: a budget that covers meetings is spent).
export function askBlocked(status: Pick<AskStatus, 'enabled' | 'reason'> | undefined, ai: AiAvailabilityStatus | undefined): 'off' | 'forbidden' | 'paused' | 'budget' | 'noModel' | null {
  if (!status) return 'off';
  if (!status.enabled) return status.reason ?? 'off';
  if (ai === 'off') return 'noModel';
  if (ai === 'budgetStop') return 'budget';
  return null;
}

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function failureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

// The chip under a sentence: the meeting, its date and the time of the line it rests on; it opens the transcript at that line.
function Chip({ slug, source }: { slug: string; source: MeetingSearchHit }) {
  const t = useTranslations('meetings.ask');
  const f = useFormat();
  const seconds = typeof source.startSeconds === 'number' && Number.isFinite(source.startSeconds) && source.startSeconds > 0 ? source.startSeconds : 0;
  const time = clock(Math.min(ASK_CLOCK_MAX_SECONDS, seconds));
  let date = '';
  if (defaultFormatDate(source.heldAt) !== '') {
    try {
      date = f.date(source.heldAt);
    } catch {
      date = '';
    }
  }
  const label = date !== '' ? t('chip', { title: source.meetingTitle, date, time }) : `${source.meetingTitle}, ${time}`;
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id: source.meetingId }}
      search={{ seg: source.segmentId }}
      className={`inline-flex max-w-full items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted/70 focus-visible:bg-muted/70 ${PHONE_TARGET}`}
      data-testid="meeting-ask-chip"
    >
      <span className="min-w-0 break-words">{label}</span>
    </Link>
  );
}

function HitList({ slug, hits, typed }: { slug: string; hits: MeetingSearchHit[]; typed: string }) {
  return <SearchResults slug={slug} result={{ hits, hasMore: false, capped: false }} typed={typed} page={1} onPage={() => undefined} />;
}

// The answer, from the server's answer alone: the sentences with their chips, or "nothing found" with the plain hit list, or the fixed words of a failure with the same list.
export function AskResult({ slug, answer, typed, question }: { slug: string; answer: AskAnswer; typed: string; question?: string | null | undefined }) {
  const t = useTranslations('meetings.ask');
  const f = useFormat();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [prevAnswer, setPrevAnswer] = useState(answer);
  const [prevSlug, setPrevSlug] = useState(slug);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A copy in flight: a second click before it settles does nothing (#10820).
  const copyingRef = useRef(false);

  if (answer !== prevAnswer || slug !== prevSlug) {
    setPrevAnswer(answer);
    setPrevSlug(slug);
    setCopyState('idle');
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyingRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    copyingRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [answer, slug]);

  const copyPayload = formatAskAnswerCopy(answer, { question, formatDate: f.date, formatTime: clock });
  const handleCopy = () => {
    if (copyPayload === '' || copyingRef.current) return;
    copyingRef.current = true;
    const seq = ++copySeqRef.current;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const settle = (ok: boolean) => {
      if (copySeqRef.current === seq) copyingRef.current = false;
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      setCopyState(ok ? 'copied' : 'failed');
      copyTimerRef.current = setTimeout(() => {
        if (mountedRef.current && copySeqRef.current === seq) {
          setCopyState('idle');
          copyTimerRef.current = null;
        }
      }, ASK_COPY_FEEDBACK_MS);
    };
    void copyText(copyPayload).then(settle, () => settle(false));
  };

  if (answer.state === 'answered') {
    const droppedCount = finiteCount(answer.dropped);
    const dropped = droppedCount === null ? null : Math.floor(droppedCount);
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="meeting-ask-answer">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">{t('answerTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-md:min-h-11"
            disabled={copyPayload === ''}
            onClick={handleCopy}
            data-testid="meeting-ask-copy"
          >
            {copyState === 'copied' ? t('workbench.copiedAnswer') : t('workbench.copyAnswer')}
          </Button>
        </div>
        <p
          className={copyState === 'idle' ? 'sr-only' : copyState === 'failed' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}
          role="status"
          aria-live="polite"
          data-testid="meeting-ask-copy-status"
        >
          {copyState === 'copied' ? t('workbench.copiedAnswerStatus') : copyState === 'failed' ? t('workbench.copyAnswerFailed') : ''}
        </p>
        <ol className="space-y-3">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="meeting-ask-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <div className="flex flex-wrap gap-1">
                {citedPlaces(sentence.sources, Array.isArray(answer.sources) ? answer.sources.length : 0).map((place) => {
                  const source = answer.sources[place];
                  return source ? <Chip key={`${index}-${place}`} slug={slug} source={source} /> : null;
                })}
              </div>
            </li>
          ))}
        </ol>
        {dropped !== null && dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(dropped) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'meeting-ask-failed' : 'meeting-ask-none'}>
      {answer.state === 'failed' ? <ErrorText>{`${t('failed')} ${t(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText> : <p className="text-sm font-medium">{t('none')}</p>}
      {answer.hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{t('noneHits')}</p>
          <HitList slug={slug} hits={answer.hits} typed={typed} />
        </>
      )}
    </div>
  );
}

/** The note under an answer when the member's search used its whole reach of 200 hits before it came to the window's first day, so older lines inside the window may be left out (#9236). */
export function AskReachNote() {
  const t = useTranslations('meetings.ask');
  return (
    <p className="text-xs text-muted-foreground" data-testid="meeting-ask-cut">
      {t('cutNote')}
    </p>
  );
}

export function MeetingAsk({ slug }: { slug: string }) {
  const t = useTranslations('meetings.ask');
  const f = useFormat();
  const queryClient = useQueryClient();
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const inputId = `${baseId}-input`;
  const counterId = `${baseId}-counter`;
  const windowId = `${baseId}-window`;
  const hintId = `${baseId}-hint`;
  const shortcutHintId = `${baseId}-shortcut-hint`;
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  // What was asked, for the highlight of the plain hit list and the plain search when Vy cannot be asked.
  const [asked, setAsked] = useState<string | null>(null);
  const [plain, setPlain] = useState<string | null>(null);
  // The window of the meetings that are read (#9236, A3e): "all" is every meeting the member reads, as before; the other windows only narrow it and are sent as `window`. Shown only when Vy can be asked: the plain
  // search without Vy is the member's own search and takes no window.
  const [askWindow, setAskWindow] = useState<AskWindow>('all');
  const [answerState, setAnswerState] = useState<AskAnswer | null>(null);
  const [askError, setAskError] = useState<unknown>(null);
  const [isPendingReq, setIsPendingReq] = useState(false);
  const [prevSlug, setPrevSlug] = useState(slug);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  // Taken synchronously before a paid Vy call and released when it settles, is cleared, its window or org changes, or the box unmounts (#10820):
  // a double click, a starter chip and Ctrl+Enter in the same tick send one call, not two.
  const pendingLockRef = useRef(false);

  // Another org: nothing of the last org's question, answer, search or window stays on screen (#10820).
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setText('');
    setTooShort(false);
    setAsked(null);
    setPlain(null);
    setAskWindow('all');
    setAnswerState(null);
    setAskError(null);
    setIsPendingReq(false);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
      pendingLockRef.current = false;
    };
  }, []);

  const ask = useMutation({
    mutationFn: ({ question, window }: { question: string; window: AskWindow }): Promise<AskAnswer> =>
      orpc.meetings.ask.ask.call({ question, ...(window === 'all' ? {} : { window }) }),
    // A settled call may have spent budget: the meter and the ask status read again, so the "budget left" line is current (#10820).
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
    },
  });
  const askReset = ask.reset;

  // Late answers of the last org are dropped and its lock is released when the org changes.
  useEffect(() => {
    reqSeqRef.current += 1;
    pendingLockRef.current = false;
    askReset();
  }, [slug, askReset]);
  const search = useQuery({
    ...orpc.meetings.search.queryOptions({ input: { q: plain ?? '-', limit: 20, offset: 0 } }),
    enabled: plain !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const blocked = askBlocked(status.data, ai.status);
  const cost = status.data?.estimate?.cost ?? null;
  const inputTokens = finiteCount(status.data?.estimate?.inputTokens);
  const outputTokens = finiteCount(status.data?.estimate?.outputTokens);
  const tokens = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
  const left = budgetLeftPercent(ai.percent);
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const runQuestion = (rawQuestion: string) => {
    if (pendingLockRef.current) return;
    const question = cleanAskQuestion(rawQuestion);
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    const seq = ++reqSeqRef.current;
    if (blocked === null) {
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setIsPendingReq(true);
      pendingLockRef.current = true;
      ask.mutate(
        { question, window: askWindow },
        {
          onSuccess: (data) => {
            if (!mountedRef.current || reqSeqRef.current !== seq) return;
            pendingLockRef.current = false;
            setIsPendingReq(false);
            setAnswerState(data);
          },
          onError: (err) => {
            if (!mountedRef.current || reqSeqRef.current !== seq) return;
            pendingLockRef.current = false;
            setIsPendingReq(false);
            setAskError(err);
          },
        },
      );
    } else {
      // Vy cannot be asked: the same words, as a plain search of the transcripts the member reads (no model, nothing to approve).
      ask.reset();
      setIsPendingReq(false);
      setAnswerState(null);
      setAskError(null);
      const words = askKeywords(question, 3).join(' ');
      setPlain(words.length >= 2 ? words : question.slice(0, 200));
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (isPendingReq || pendingLockRef.current) return;
    runQuestion(text);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    pendingLockRef.current = false;
    ask.reset();
    setIsPendingReq(false);
    setAnswerState(null);
    setAskError(null);
    setAsked(null);
    setPlain(null);
    setText('');
    setTooShort(false);
  };

  const hasContentOrResult =
    text.length > 0 || asked !== null || plain !== null || tooShort || answerState !== null || askError !== null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // A Vietnamese (Telex/VNI) or CJK composition owns Enter and Escape until it ends.
    if (isImeComposing(e)) return;
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      if (!isPendingReq && !pendingLockRef.current) runQuestion(text);
      return;
    }
    if (shouldClearAskOnEscape(e, hasContentOrResult)) {
      e.preventDefault();
      e.stopPropagation();
      clear();
    }
  };

  // Nothing to show before the server has answered (a deployment whose API does not know the box would show nothing, not a broken form).
  if (!status.data) return null;
  const describedBy = charCount.visible ? `${hintId} ${shortcutHintId} ${counterId}` : `${hintId} ${shortcutHintId}`;

  return (
    <section className="space-y-3" aria-labelledby={labelId} data-testid="meeting-ask">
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
                data-testid="meeting-ask-counter"
              >
                {t('workbench.charCount', { count: String(charCount.count), max: String(charCount.max) })}
              </span>
            )}
          </div>
          <Textarea
            id={inputId}
            data-testid="meeting-ask-input"
            aria-describedby={describedBy}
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
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.startersLabel')} data-testid="meeting-ask-starters">
          <span className="text-xs text-muted-foreground">{t('workbench.startersLabel')}</span>
          {ASK_STARTERS.map((starter) => (
            <Button
              key={starter.id}
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11"
              disabled={isPendingReq}
              onClick={() => {
                if (isPendingReq || pendingLockRef.current) return;
                const starterQuestion = t(`workbench.${starter.questionKey}`);
                setText(starterQuestion);
                runQuestion(starterQuestion);
              }}
              data-testid={`meeting-ask-starter-${starter.id}`}
            >
              {t(`workbench.${starter.labelKey}`)}
            </Button>
          ))}
        </div>
        {blocked === null && (
          <div className="flex flex-wrap items-center gap-2">
            <Label htmlFor={windowId} className="text-xs">
              {t('window')}
            </Label>
            <NativeSelect
              id={windowId}
              className="max-md:min-h-11"
              value={askWindow}
              disabled={isPendingReq}
              onChange={(e) => {
                // The answer on screen is for the window it was asked in: a new window clears it, and the question typed stays.
                const next = e.target.value;
                if (!(ASK_WINDOWS as readonly string[]).includes(next)) return;
                reqSeqRef.current += 1;
                pendingLockRef.current = false;
                setAskWindow(next as AskWindow);
                ask.reset();
                setIsPendingReq(false);
                setAnswerState(null);
                setAskError(null);
                setAsked(null);
                setPlain(null);
              }}
              data-testid="meeting-ask-window"
            >
              {ASK_WINDOWS.map((w) => (
                <NativeSelectOption key={w} value={w}>
                  {t(`windows.${w}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" className="max-md:min-h-11" loading={isPendingReq || (plain !== null && search.isFetching)} disabled={isPendingReq}>
            {blocked === null ? t('submit') : t('submitSearch')}
          </Button>
          {(asked !== null || text.length > 0 || tooShort) && (
            <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear} data-testid="meeting-ask-clear">
              {t('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="meeting-ask-blocked">
              {t(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
          {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
          {blocked === null && left !== null && (
            <span className={left <= ASK_BUDGET_LOW_PERCENT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'} data-testid="meeting-ask-budget">
              {t(left <= ASK_BUDGET_LOW_PERCENT ? 'budgetLow' : 'budgetLeft', { left: String(left) })}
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
        {tooShort && <ErrorText>{t('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {isPendingReq && <p className="text-xs">{t('running')}</p>}
        {askError !== null && <ErrorText>{errorMessage(askError)}</ErrorText>}
        {answerState !== null && asked !== null && <AskResult slug={slug} answer={answerState} typed={askKeywords(asked, 6).join(' ')} question={asked} />}
        {answerState?.meetingsCut === true && asked !== null && <AskReachNote />}
        {plain !== null && asked !== null && (
          <div className="space-y-2" data-testid="meeting-ask-plain">
            <p className="text-xs text-muted-foreground">{t('searchNote', { words: plain })}</p>
            {search.error && <ErrorText>{errorMessage(search.error)}</ErrorText>}
            {search.data && <SearchResults slug={slug} result={search.data} typed={plain} page={1} onPage={() => undefined} />}
          </div>
        )}
      </div>
    </section>
  );
}
