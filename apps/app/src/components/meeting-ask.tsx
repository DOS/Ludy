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
import { VyRecipeBar, VyRecipePalette, useVyRecipeScopeKey, useVyRecipes } from './meeting-vy-recipe-palette.tsx';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'ASK_TIMEOUT', 'ASK_FAILED', 'ASK_UNPARSABLE', 'ASK_TOO_LONG', 'ASK_NOTHING', 'ASK_BUSY'] as const;
const AI_STATUS_ERROR_CODES = new Set(['AI_BUDGET_EXHAUSTED', 'AI_STOPPED']);
const ASK_STARTERS = getAskStarters('all');
// Control and format characters (zero-width, bidi, BOM) and lone surrogates; tab, line feed and carriage return stay (#10820).
// ZWJ is a format character too, so an emoji sequence splits into its parts; harmless for a question.
const INVISIBLE_CHARS = /(?![\t\n\r])[\p{Cc}\p{Cf}\p{Cs}]/gu;

/** Strips invisible control/format/bidi chars and lone surrogates, composes Vietnamese NFD to NFC, and trims whitespace (#10820). */
export function cleanAskQuestion(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(INVISIBLE_CHARS, '').normalize('NFC').trim();
}

/** Returns distinct valid integer citation indices inside `count` sources so duplicate or out-of-bounds indices never render chips (#10820). */
export function citedPlaces(places: readonly unknown[] | null | undefined, count: number): number[] {
  if (!Array.isArray(places) || !Number.isInteger(count) || count <= 0) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const place of places) {
    if (typeof place !== 'number' || !Number.isInteger(place) || place < 0 || place >= count || seen.has(place)) continue;
    seen.add(place);
    out.push(place);
  }
  return out;
}

/** Returns a finite non-negative integer count of dropped sentences, or 0 for malformed/non-finite telemetry (#10820). */
export function safeDroppedCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return 0;
  return Math.floor(value);
}

type AskMutationVars = {
  question: string;
  window: AskWindow;
  reqSlug: string;
  seq: number;
};

/** Returns remaining AI budget percentage clamped to [0, 100], or null when percent is absent or non-finite. */
export function safeBudgetLeft(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, Math.round(100 - percent)));
}

/** Returns finite non-negative estimated total tokens, or null for malformed payloads. */
export function safeEstimateTokens(estimate: AskStatus['estimate'] | null | undefined): number | null {
  if (!estimate || typeof estimate !== 'object') return null;
  const { inputTokens, outputTokens } = estimate;
  if (
    typeof inputTokens !== 'number' ||
    typeof outputTokens !== 'number' ||
    !Number.isFinite(inputTokens) ||
    !Number.isFinite(outputTokens) ||
    inputTokens < 0 ||
    outputTokens < 0
  ) {
    return null;
  }
  const total = inputTokens + outputTokens;
  return Number.isFinite(total) ? Math.round(total) : null;
}

/** Formats a source heldAt ISO timestamp safely, returning '' on blank, invalid Gregorian dates, or formatter errors. */
export function safeFormatHeldAt(heldAt: string | null | undefined, formatDate: (value: string) => string): string {
  if (typeof heldAt !== 'string') return '';
  const trimmed = heldAt.trim();
  if (trimmed === '' || defaultFormatDate(trimmed) === '') return '';
  try {
    const formatted = formatDate(trimmed);
    if (typeof formatted !== 'string') return '';
    const clean = formatted.trim();
    return clean === '' || clean.toLowerCase() === 'invalid date' ? '' : clean;
  } catch {
    return '';
  }
}

/** Formats transcript seconds safely, clamping non-finite, negative, or out-of-range values to [0, ASK_CLOCK_MAX_SECONDS]. */
export function safeAskClock(seconds: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return clock(0);
  return clock(Math.min(ASK_CLOCK_MAX_SECONDS, seconds));
}

/** True when a thrown RPC error indicates AI budget exhaustion or an AI kill switch so status queries should refresh immediately. */
export function isAiStatusError(err: unknown, seen: Set<unknown> = new Set()): boolean {
  if (typeof err === 'string') {
    return AI_STATUS_ERROR_CODES.has(err) || err.includes('AI_BUDGET_EXHAUSTED') || err.includes('AI_STOPPED');
  }
  if (!err || typeof err !== 'object' || seen.has(err)) return false;
  seen.add(err);
  const record = err as { code?: unknown; data?: { code?: unknown }; cause?: unknown; message?: unknown };
  if (typeof record.code === 'string' && AI_STATUS_ERROR_CODES.has(record.code)) return true;
  if (typeof record.data?.code === 'string' && AI_STATUS_ERROR_CODES.has(record.data.code)) return true;
  if (typeof record.message === 'string' && (record.message.includes('AI_BUDGET_EXHAUSTED') || record.message.includes('AI_STOPPED'))) {
    return true;
  }
  return record.cause !== undefined && isAiStatusError(record.cause, seen);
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
  const title = typeof source.meetingTitle === 'string' ? source.meetingTitle : '';
  const date = safeFormatHeldAt(source.heldAt, f.date);
  const time = safeAskClock(source.startSeconds);
  const chipLabel = date !== '' ? t('chip', { title, date, time }) : [title, time].filter((part) => part !== '').join(', ');
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id: source.meetingId }}
      search={{ seg: source.segmentId }}
      className={`inline-flex max-w-full items-center rounded-full border border-border bg-muted px-2 py-0.5 text-xs text-foreground transition-colors hover:bg-muted/70 focus-visible:bg-muted/70 ${PHONE_TARGET}`}
      data-testid="meeting-ask-chip"
    >
      <span className="min-w-0 break-words">{chipLabel}</span>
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
  const [copying, setCopying] = useState(false);
  const [prevCopySource, setPrevCopySource] = useState<{ slug: string; answer: AskAnswer; question: string | null | undefined }>({
    slug,
    answer,
    question,
  });
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCopyEffectSourceRef = useRef<{ slug: string; answer: AskAnswer; question: string | null | undefined }>({
    slug,
    answer,
    question,
  });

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

  const copyPayload = formatAskAnswerCopy(answer, {
    question,
    formatDate: (iso) => safeFormatHeldAt(iso, f.date),
    formatTime: safeAskClock,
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

  if (answer.state === 'answered') {
    const sources = Array.isArray(answer.sources) ? answer.sources : [];
    const sentences = Array.isArray(answer.sentences) ? answer.sentences : [];
    const dropped = safeDroppedCount(answer.dropped);
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="meeting-ask-answer">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold">{t('answerTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-md:min-h-11"
            disabled={copyPayload === '' || copying}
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
          {sentences.map((sentence, index) => {
            if (!sentence || typeof sentence !== 'object') return null;
            return (
              <li key={index} className="space-y-1" data-testid="meeting-ask-sentence">
                <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
                <div className="flex flex-wrap gap-1">
                  {citedPlaces(sentence.sources, sources.length).map((place) => {
                    const source = sources[place];
                    return source ? <Chip key={`${index}-${place}`} slug={slug} source={source} /> : null;
                  })}
                </div>
              </li>
            );
          })}
        </ol>
        {dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(dropped) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  const hits = Array.isArray(answer.hits) ? answer.hits : [];
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'meeting-ask-failed' : 'meeting-ask-none'}>
      {answer.state === 'failed' ? <ErrorText>{`${t('failed')} ${t(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText> : <p className="text-sm font-medium">{t('none')}</p>}
      {hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{t('noneHits')}</p>
          <HitList slug={slug} hits={hits} typed={typed} />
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
  const queryClient = useQueryClient();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const inputId = `${baseId}-input`;
  const counterId = `${baseId}-counter`;
  const windowId = `${baseId}-window`;
  const hintId = `${baseId}-hint`;
  const shortcutHintId = `${baseId}-shortcut-hint`;
  const tooShortId = `${baseId}-too-short`;
  const errorId = `${baseId}-error`;
  const searchErrorId = `${baseId}-search-error`;

  const t = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  // What was asked, for the highlight of the plain hit list and the plain search when Vy cannot be asked.
  const [asked, setAsked] = useState<string | null>(null);
  const [plain, setPlain] = useState<string | null>(null);
  // The window of the meetings that are read (#9236, A3e): "all" is every meeting the member reads, as before; the other windows only narrow it and are sent as `window`. Shown only when Vy can be asked: the plain
  // search without Vy is the member's own search and takes no window.
  const [askWindow, setAskWindow] = useState<AskWindow>('all');
  const [answerState, setAnswerState] = useState<{ slug: string; answer: AskAnswer } | null>(null);
  const [askError, setAskError] = useState<{ slug: string; error: unknown } | null>(null);
  const [isPendingReq, setIsPendingReq] = useState(false);
  const [prevSlug, setPrevSlug] = useState(slug);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const paletteContainerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const activeSlugRef = useRef(slug);

  const invalidateAiStatus = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.ai.meter.key() });
  };

  const ask = useMutation({
    mutationFn: async ({ question, window, reqSlug, seq }: AskMutationVars): Promise<AskAnswer> => {
      try {
        return await orpc.meetings.ask.ask.call({ question, ...(window === 'all' ? {} : { window }) });
      } finally {
        if (reqSeqRef.current === seq && activeSlugRef.current === reqSlug) {
          inFlightRef.current = false;
        }
      }
    },
    onSuccess: (data, { reqSlug, seq }) => {
      if (mountedRef.current && activeSlugRef.current === reqSlug) {
        invalidateAiStatus();
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeSlugRef.current !== reqSlug) return;
      setIsPendingReq(false);
      setAnswerState({ slug: reqSlug, answer: data });
    },
    onError: (err, { reqSlug, seq }) => {
      if (mountedRef.current && activeSlugRef.current === reqSlug && isAiStatusError(err)) {
        invalidateAiStatus();
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeSlugRef.current !== reqSlug) return;
      setIsPendingReq(false);
      setAskError({ slug: reqSlug, error: err });
    },
    onSettled: (_data, _err, { reqSlug, seq }) => {
      if (reqSeqRef.current === seq && activeSlugRef.current === reqSlug) {
        inFlightRef.current = false;
        if (mountedRef.current) {
          setIsPendingReq(false);
        }
      }
    },
  });
  const { reset: resetAsk } = ask;

  // Reset immediately during render when switching org slug so zero frames leak Org A state or citations into Org B.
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
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeSlugRef.current === slug) return;
    activeSlugRef.current = slug;
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    resetAsk();
    setText('');
    setTooShort(false);
    setAsked(null);
    setPlain(null);
    setAskWindow('all');
    setAnswerState(null);
    setAskError(null);
    setIsPendingReq(false);
  }, [slug, resetAsk]);

  const searchOptions = orpc.meetings.search.queryOptions({ input: { q: plain ?? '-', limit: 20, offset: 0 } });
  const search = useQuery({
    ...searchOptions,
    queryKey: [...searchOptions.queryKey, { orgSlug: slug }],
    enabled: plain !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const blocked = askBlocked(status.data, ai.status);
  const rawCost = typeof status.data?.estimate?.cost === 'string' ? status.data.estimate.cost.trim() : '';
  const cost = rawCost !== '' ? rawCost : null;
  const tokens = safeEstimateTokens(status.data?.estimate);
  const left = safeBudgetLeft(ai.percent);
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);
  const visibleAnswer = answerState !== null && answerState.slug === slug ? answerState.answer : null;
  const visibleError = askError !== null && askError.slug === slug ? askError.error : null;

  const runQuestion = (rawQuestion: string) => {
    if (!status.data || inFlightRef.current || isPendingReq) return;
    const question = cleanAskQuestion(rawQuestion);
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    const reqSlug = slug;
    const seq = ++reqSeqRef.current;
    if (blocked === null) {
      inFlightRef.current = true;
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setIsPendingReq(true);
      try {
        ask.mutate({ question, window: askWindow, reqSlug, seq });
      } catch (err) {
        if (reqSeqRef.current === seq && activeSlugRef.current === reqSlug) {
          inFlightRef.current = false;
          setIsPendingReq(false);
          setAskError({ slug: reqSlug, error: err });
        }
      }
    } else {
      // Vy cannot be asked: the same words, as a plain search of the transcripts the member reads (no model, nothing to approve).
      inFlightRef.current = false;
      ask.reset();
      setIsPendingReq(false);
      setAnswerState(null);
      setAskError(null);
      const words = askKeywords(question, 3).join(' ');
      setPlain(words.length >= 2 ? words : question.slice(0, 200));
    }
  };

  const recipeScope = useVyRecipeScopeKey({
    queryClient,
    readOrgQueryKey: () => orpc.org.get.queryOptions().queryKey,
    readMeQueryKey: () => orpc.me.get.queryOptions().queryKey,
    fallbackOrgSlug: slug,
  });

  const recipes = useVyRecipes({
    scopeKey: recipeScope.scopeKey,
    provisionalScope: recipeScope.provisional,
    resetKey: slug,
    text,
    disabled: isPendingReq,
    containerRef: paletteContainerRef,
    onExecuteRecipe: (resolvedPrompt) => {
      if (inFlightRef.current || isPendingReq) return;
      setText(resolvedPrompt);
      runQuestion(resolvedPrompt);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || isPendingReq) return;
    const resolved = recipes.resolveSubmitText(text);
    if (resolved !== text) setText(resolved);
    runQuestion(resolved);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    inFlightRef.current = false;
    ask.reset();
    setIsPendingReq(false);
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
    text.length > 0 || asked !== null || plain !== null || tooShort || visibleAnswer !== null || visibleError !== null || isPendingReq;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // A Vietnamese (Telex/VNI) or CJK composition owns Enter and Escape until it ends (#10820).
    if (isImeComposing(e)) return;
    if (recipes.handleTextareaKeyDown(e)) return;
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      if (!inFlightRef.current && !isPendingReq) {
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

  // Nothing to show before the server has answered (a deployment whose API does not know the box would show nothing, not a broken form).
  if (!status.data) return null;
  const hasSearchError = plain !== null && asked !== null && Boolean(search.error);
  const describedByParts = [hintId, shortcutHintId];
  if (charCount.visible) describedByParts.push(counterId);
  if (tooShort) describedByParts.push(tooShortId);
  if (visibleError !== null) describedByParts.push(errorId);
  if (hasSearchError) describedByParts.push(searchErrorId);
  const describedBy = describedByParts.join(' ');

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
          <div ref={paletteContainerRef} className="relative">
            <Textarea
              ref={textareaRef}
              id={inputId}
              data-testid="meeting-ask-input"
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
              testIdPrefix="meeting-ask"
              onHighlight={recipes.setActiveIndex}
              onSelect={recipes.selectPaletteRecipe}
            />
          </div>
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
                if (inFlightRef.current || isPendingReq) return;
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
        <VyRecipeBar
          allRecipes={recipes.allRecipes}
          customRecipes={recipes.customRecipes}
          disabled={isPendingReq}
          managerOpen={recipes.managerOpen}
          storageUnavailable={recipes.storageUnavailable}
          testIdPrefix="meeting-ask"
          onSelect={recipes.selectRecipe}
          onToggleManager={recipes.toggleManager}
          onAddCustom={recipes.addCustomRecipe}
          onRemoveCustom={recipes.removeCustomRecipe}
        />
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
                if (inFlightRef.current || isPendingReq) return;
                const nextWindow = e.target.value;
                if (!(ASK_WINDOWS as readonly string[]).includes(nextWindow)) return;
                // The answer on screen is for the window it was asked in: a new window clears it, and the question typed stays.
                reqSeqRef.current += 1;
                inFlightRef.current = false;
                setAskWindow(nextWindow as AskWindow);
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
          <Button
            type="submit"
            className="max-md:min-h-11"
            loading={isPendingReq || (plain !== null && search.isFetching)}
            disabled={isPendingReq}
            data-testid="meeting-ask-submit"
          >
            {blocked === null ? t('submit') : t('submitSearch')}
          </Button>
          {hasContentOrResult && (
            <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear} data-testid="meeting-ask-clear">
              {t('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-ask-blocked">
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
      <div>
        <div className="space-y-2">
          {tooShort && <ErrorText id={tooShortId}>{t('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
          {isPendingReq && (
            <p className="text-xs" role="status" aria-live="polite" data-testid="meeting-ask-status">
              {t('running')}
            </p>
          )}
          {visibleError !== null && <ErrorText id={errorId}>{errorMessage(visibleError)}</ErrorText>}
          {visibleAnswer !== null && asked !== null && visibleAnswer.state === 'failed' && (
            <AskResult slug={slug} answer={visibleAnswer} typed={askKeywords(asked, 6).join(' ')} question={asked} />
          )}
        </div>
        <div aria-live="polite" data-testid="meeting-ask-live-results">
          {((visibleAnswer !== null && asked !== null && visibleAnswer.state !== 'failed') ||
            (visibleAnswer?.meetingsCut === true && asked !== null)) && (
            <div className="mt-2 space-y-2">
              {visibleAnswer !== null && asked !== null && visibleAnswer.state !== 'failed' && (
                <AskResult slug={slug} answer={visibleAnswer} typed={askKeywords(asked, 6).join(' ')} question={asked} />
              )}
              {visibleAnswer?.meetingsCut === true && asked !== null && <AskReachNote />}
            </div>
          )}
        </div>
        {plain !== null && asked !== null && (
          <div className="mt-2 space-y-2" data-testid="meeting-ask-plain">
            <p className="text-xs text-muted-foreground">{t('searchNote', { words: plain })}</p>
            {search.error && <ErrorText id={searchErrorId}>{errorMessage(search.error)}</ErrorText>}
            <div aria-live="polite" data-testid="meeting-ask-plain-live">
              {search.data && <SearchResults slug={slug} result={search.data} typed={plain} page={1} onPage={() => undefined} />}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
