// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi về các cuộc họp của khách này" (#5980; Workbench #9875): the question box on a contact's page and a deal's page. It is the box above the meetings list (meeting-ask.tsx, A3 #3161) limited to the meetings linked to this
// party or deal that the member reads: the member's own Vy answers from those transcript lines (the same row security, so a reader sees only the published lines of a meeting they read), every sentence carries a chip
// that opens the transcript at the line it rests on, and code checked each sentence before it got here. The answer lives only in this component's state. With Vy unavailable the same box lists the lines of those
// meetings that hold the question's main words, so the core works with AI off. The member's own Vy is the only model call, and it goes through the same budget meter as the question across meetings.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ASK_MEETINGS_MAX, ASK_QUESTION_MAX, ASK_QUESTION_MIN, ASK_WINDOWS, askKeywords, type AskAnswer, type AskStatus, type AskTarget, type AskWindow } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { AskResult, askBlocked } from './meeting-ask.tsx';
import { SearchResults } from './meeting-search.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import {
  ASK_BUDGET_LOW_PERCENT,
  getAskCharCountState,
  getAskStarters,
  shouldClearAskOnEscape,
  shouldSubmitAskShortcut,
} from '../lib/meeting-ask-workbench.ts';
import { VyRecipeBar, VyRecipePalette, useVyRecipeScopeKey, useVyRecipes } from './meeting-vy-recipe-palette.tsx';

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const ASK_CUSTOMER_STARTERS = getAskStarters('customer');

/** Resolves a route org slug to a non-empty safe segment, or null to fail closed without building broken links. */
export function resolveOrgSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed === 'undefined' ||
    trimmed === 'null' ||
    /[/?#\\\s\p{Cc}]/u.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Strips control (\p{Cc}), bidi/zero-width/format (\p{Cf}), invisible filler, variation selector,
 * Unicode tag, and lone UTF-16 surrogate characters, normalizes Vietnamese NFD to NFC, collapses
 * whitespace, trims, and bounds cleanly to ASK_QUESTION_MAX UTF-16 code units without splitting surrogates.
 */
export function sanitizeAskCustomerQuestion(raw: string): string {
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
  const normalized = out.replace(/[\p{Cc}\p{Cf}]/gu, '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (normalized.length <= ASK_QUESTION_MAX) return normalized;
  let capped = '';
  for (const cp of normalized) {
    if (capped.length + cp.length > ASK_QUESTION_MAX) break;
    capped += cp;
  }
  return capped.trim();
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

/** Returns remaining AI budget percentage clamped to [0, 100], or null when percent is non-finite or absent. */
export function safeBudgetRemainingPercent(percent: number | null | undefined): number | null {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, Math.round(100 - percent)));
}

type AskCustomerMutationVars = {
  question: string;
  target: AskTarget;
  window: AskWindow;
  reqSlug: string;
  reqTargetKey: string;
  seq: number;
};

/**
 * The box in an Inbox thread's side panel (#5980 step 2, #8164): the same box, asked about the customer this thread is linked to. It sends the conversation id only; the server finds the thread's customer and
 * answers from nothing unless the caller reads the thread and the customer is verified (a contact a person linked and a verified sender, never unverified email, bio inquiry, or lead), so a thread that does
 * not qualify gets "no lines" even if this box were shown. The panel shows it only for such a thread, and only when the customer has at least one meeting this member reads, as on the contact page.
 */
export function MeetingAskThread({ conversationId, partyId, paused = false }: { conversationId: string; partyId: string; paused?: boolean }) {
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveOrgSlug(params?.slug);
  // The server answers owners, admins and members only: a viewer gets no list and no box.
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: slug !== null && !paused, refetchOnWindowFocus: !paused, refetchOnReconnect: !paused });
  const allowed = slug !== null && org.data !== undefined && org.data.role !== 'viewer';
  const meetings = useQuery({ ...orpc.meetings.links.byTarget.queryOptions({ input: { kind: 'party', targetId: partyId } }), enabled: allowed && !paused, ...READ_ONCE, refetchOnReconnect: !paused });
  if (!allowed || (meetings.data?.length ?? 0) === 0) return null;
  return <MeetingAskCustomer kind="thread" targetId={conversationId} paused={paused} />;
}

/** The note under an answer or a plain list when the customer's meetings in the window were more than the cap and the oldest were left out (#9189). */
export function AskCutNote() {
  const t = useTranslations('meetings.askCustomer');
  return (
    <p className="text-xs text-muted-foreground" data-testid="ask-customer-cut">
      {t('cutNote', { count: String(ASK_MEETINGS_MAX) })}
    </p>
  );
}

export function MeetingAskCustomer({ kind, targetId, paused = false }: AskTarget & { paused?: boolean }) {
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
  const linesErrorId = `${baseId}-lines-error`;

  const t = useTranslations('meetings.askCustomer');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveOrgSlug(params?.slug);
  const target: AskTarget = { kind, targetId };
  const targetKey = JSON.stringify([slug ?? '', kind, targetId]);
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), enabled: slug !== null && !paused, ...READ_ONCE, refetchOnReconnect: !paused });
  const ai = useAiAvailability('meetings', { enabled: slug !== null && !paused });
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  // The window of the customer's meetings that are read (#9189, A3d): "all" is every linked meeting, as before; the other windows only narrow it and are sent as `window`.
  const [askWindow, setAskWindow] = useState<AskWindow>('all');
  // The question of a plain list, when Vy cannot be asked.
  const [plain, setPlain] = useState<string | null>(null);
  const [answerState, setAnswerState] = useState<{ targetKey: string; answer: AskAnswer } | null>(null);
  const [askError, setAskError] = useState<{ targetKey: string; error: unknown } | null>(null);
  const [pendingState, setPendingState] = useState<{ targetKey: string; seq: number } | null>(null);
  const [prevTargetKey, setPrevTargetKey] = useState(targetKey);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const paletteContainerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const askInFlightRef = useRef(false);
  const activeSlugRef = useRef<string | null>(slug);
  const activeTargetKeyRef = useRef(targetKey);

  const ask = useMutation({
    mutationFn: ({ question, target: reqTarget, window }: AskCustomerMutationVars): Promise<AskAnswer> =>
      orpc.meetings.ask.ask.call({ question, target: reqTarget, ...(window === 'all' ? {} : { window }) }),
    onSuccess: (data, { reqSlug, reqTargetKey, seq }) => {
      if (reqSeqRef.current === seq && activeTargetKeyRef.current === reqTargetKey) {
        askInFlightRef.current = false;
      }
      if (mountedRef.current && activeSlugRef.current === reqSlug) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.ask.status.key() });
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeTargetKeyRef.current !== reqTargetKey) return;
      setPendingState(null);
      setAnswerState({ targetKey: reqTargetKey, answer: data });
    },
    onError: (err, { reqTargetKey, seq }) => {
      if (reqSeqRef.current === seq && activeTargetKeyRef.current === reqTargetKey) {
        askInFlightRef.current = false;
      }
      if (!mountedRef.current || reqSeqRef.current !== seq || activeTargetKeyRef.current !== reqTargetKey) return;
      setPendingState(null);
      setAskError({ targetKey: reqTargetKey, error: err });
    },
    onSettled: (_data, _err, { reqTargetKey, seq }) => {
      if (reqSeqRef.current === seq && activeTargetKeyRef.current === reqTargetKey) {
        askInFlightRef.current = false;
        if (mountedRef.current) {
          setPendingState(null);
        }
      }
    },
  });
  const { reset: resetAsk } = ask;

  // Reset immediately during render when switching org, customer, deal, or thread so no frame leaks answers or draft text across scopes.
  if (targetKey !== prevTargetKey) {
    setPrevTargetKey(targetKey);
    setText('');
    setTooShort(false);
    setAsked(null);
    setAskWindow('all');
    setPlain(null);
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
    if (activeTargetKeyRef.current === targetKey) return;
    activeSlugRef.current = slug;
    activeTargetKeyRef.current = targetKey;
    reqSeqRef.current += 1;
    askInFlightRef.current = false;
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
    resetAsk();
  }, [slug, targetKey, resetAsk]);

  const windowInput = askWindow === 'all' ? {} : { window: askWindow };
  const linesOptions = orpc.meetings.ask.lines.queryOptions({
    input: { question: plain ?? '-'.repeat(ASK_QUESTION_MIN), target, ...windowInput },
  });
  const lines = useQuery({
    ...linesOptions,
    queryKey: [...linesOptions.queryKey, { orgSlug: slug ?? '' }],
    enabled: slug !== null && plain !== null && !paused,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: !paused,
  });

  const blocked = askBlocked(status.data, ai.status);
  const isAskPending = pendingState !== null && pendingState.targetKey === targetKey;
  const isBusy = isAskPending || (plain !== null && lines.isFetching);

  const submitAsk = (rawQuestion: string) => {
    if (slug === null || !status.data || askInFlightRef.current || isBusy) return;
    const question = sanitizeAskCustomerQuestion(rawQuestion);
    if (Array.from(question).length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    const reqSlug = slug;
    const reqTargetKey = targetKey;
    const reqTarget: AskTarget = { kind, targetId };
    const seq = ++reqSeqRef.current;
    if (blocked === null) {
      askInFlightRef.current = true;
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setPendingState({ targetKey: reqTargetKey, seq });
      try {
        ask.mutate({ question, target: reqTarget, window: askWindow, reqSlug, reqTargetKey, seq });
      } catch (err) {
        if (reqSeqRef.current === seq && activeTargetKeyRef.current === reqTargetKey) {
          askInFlightRef.current = false;
          setPendingState(null);
          setAskError({ targetKey: reqTargetKey, error: err });
        }
      }
    } else {
      // Vy cannot be asked: the lines of this customer's meetings that hold the question's main words (no model, nothing to approve).
      askInFlightRef.current = false;
      ask.reset();
      setPendingState(null);
      setAnswerState(null);
      setAskError(null);
      setPlain(question);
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
    resetKey: targetKey,
    text,
    disabled: isBusy,
    containerRef: paletteContainerRef,
    onExecuteRecipe: (resolvedPrompt) => {
      if (askInFlightRef.current || isBusy) return;
      setText(resolvedPrompt);
      submitAsk(resolvedPrompt);
    },
  });

  // Fail closed without a valid org slug, and show nothing before the server has answered (a deployment whose API does not know the box shows nothing, not a broken form). Every hook is above this line.
  if (slug === null || !status.data) return null;

  const rawCost = typeof status.data.estimate?.cost === 'string' ? status.data.estimate.cost.trim() : '';
  const cost = rawCost !== '' ? rawCost : null;
  const tokens = safeEstimateTokens(status.data.estimate);
  const left = safeBudgetRemainingPercent(ai.percent);
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const visibleAnswer = answerState !== null && answerState.targetKey === targetKey ? answerState.answer : null;
  const visibleError = askError !== null && askError.targetKey === targetKey ? askError.error : null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (askInFlightRef.current || isBusy) return;
    const resolved = recipes.resolveSubmitText(text);
    if (resolved !== text) setText(resolved);
    submitAsk(resolved);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    askInFlightRef.current = false;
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
    text.length > 0 || asked !== null || plain !== null || tooShort || visibleAnswer !== null || visibleError !== null || isAskPending;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (recipes.handleTextareaKeyDown(e)) return;
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      if (!askInFlightRef.current && !isBusy) {
        const resolved = recipes.resolveSubmitText(text);
        if (resolved !== text) setText(resolved);
        submitAsk(resolved);
      }
      return;
    }
    if (shouldClearAskOnEscape(e, hasContentOrResult)) {
      e.preventDefault();
      e.stopPropagation();
      clear();
    }
  };

  const hasLinesError = plain !== null && asked !== null && Boolean(lines.error);
  const describedByParts = [hintId, shortcutHintId];
  if (charCount.visible) describedByParts.push(counterId);
  if (tooShort) describedByParts.push(tooShortId);
  if (visibleError !== null) describedByParts.push(errorId);
  if (hasLinesError) describedByParts.push(linesErrorId);
  const describedBy = describedByParts.join(' ');

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby={labelId} data-testid="meeting-ask-customer">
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
                data-testid="ask-customer-counter"
              >
                {t('workbench.charCount', { count: String(charCount.count), max: String(charCount.max) })}
              </span>
            )}
          </div>
          <div ref={paletteContainerRef} className="relative">
            <Textarea
              ref={textareaRef}
              id={inputId}
              data-testid="ask-customer-input"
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
              testIdPrefix="ask-customer"
              onHighlight={recipes.setActiveIndex}
              onSelect={recipes.selectPaletteRecipe}
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('workbench.startersLabel')} data-testid="ask-customer-starters">
          <span className="text-xs text-muted-foreground">{t('workbench.startersLabel')}</span>
          {ASK_CUSTOMER_STARTERS.map((starter) => (
            <Button
              key={starter.id}
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11"
              disabled={isBusy}
              onClick={() => {
                if (askInFlightRef.current || isBusy) return;
                const starterQuestion = t(`workbench.${starter.questionKey}`);
                setText(starterQuestion);
                submitAsk(starterQuestion);
              }}
              data-testid={`ask-customer-starter-${starter.id}`}
            >
              {t(`workbench.${starter.labelKey}`)}
            </Button>
          ))}
        </div>
        <VyRecipeBar
          allRecipes={recipes.allRecipes}
          customRecipes={recipes.customRecipes}
          disabled={isBusy}
          managerOpen={recipes.managerOpen}
          storageUnavailable={recipes.storageUnavailable}
          testIdPrefix="ask-customer"
          onSelect={recipes.selectRecipe}
          onToggleManager={recipes.toggleManager}
          onAddCustom={recipes.addCustomRecipe}
          onRemoveCustom={recipes.removeCustomRecipe}
        />
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={windowId} className="text-xs">
            {t('window')}
          </Label>
          <NativeSelect
            id={windowId}
            className="max-md:min-h-11"
            value={askWindow}
            disabled={isBusy}
            onChange={(e) => {
              if (askInFlightRef.current || isBusy) return;
              const nextWindow = e.target.value;
              if (!(ASK_WINDOWS as readonly string[]).includes(nextWindow)) return;
              // The answer on screen is for the window it was asked in: a new window clears it, and the question typed stays.
              reqSeqRef.current += 1;
              askInFlightRef.current = false;
              setAskWindow(nextWindow as AskWindow);
              ask.reset();
              setPendingState(null);
              setAnswerState(null);
              setAskError(null);
              setAsked(null);
              setPlain(null);
            }}
            data-testid="ask-customer-window"
          >
            {ASK_WINDOWS.map((w) => (
              <NativeSelectOption key={w} value={w}>
                {t(`windows.${w}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" className="max-md:min-h-11" loading={isBusy} disabled={isBusy} data-testid="ask-customer-submit">
            {blocked === null ? ta('submit') : ta('submitSearch')}
          </Button>
          {hasContentOrResult && (
            <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear} data-testid="ask-customer-clear">
              {ta('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="ask-customer-blocked">
              {ta(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{ta('estimate', { cost: f.aiAmount(cost) })}</span>}
          {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{ta('estimateTokens', { tokens: f.number(tokens) })}</span>}
          {blocked === null && left !== null && (
            <span className={left <= ASK_BUDGET_LOW_PERCENT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'} data-testid="ask-customer-budget">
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
      <div>
        <div className="space-y-2">
          {tooShort && <ErrorText id={tooShortId}>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
          {isAskPending && (
            <p className="text-xs" role="status" aria-live="polite" data-testid="ask-customer-status">
              {ta('running')}
            </p>
          )}
          {visibleError !== null && <ErrorText id={errorId}>{errorMessage(visibleError)}</ErrorText>}
          {visibleAnswer !== null && asked !== null && visibleAnswer.state === 'failed' && (
            <AskResult slug={slug} answer={visibleAnswer} typed={askKeywords(asked, 6).join(' ')} question={asked} />
          )}
        </div>
        <div aria-live="polite" data-testid="ask-customer-live-results">
          {((visibleAnswer !== null && asked !== null && visibleAnswer.state !== 'failed') ||
            (asked !== null && (visibleAnswer?.meetingsCut === true || (plain !== null && lines.data?.cut === true)))) && (
            <div className="mt-2 space-y-2">
              {visibleAnswer !== null && asked !== null && visibleAnswer.state !== 'failed' && (
                <AskResult slug={slug} answer={visibleAnswer} typed={askKeywords(asked, 6).join(' ')} question={asked} />
              )}
              {asked !== null && (visibleAnswer?.meetingsCut === true || (plain !== null && lines.data?.cut === true)) && <AskCutNote />}
            </div>
          )}
        </div>
        {plain !== null && asked !== null && (
          <div className="mt-2 space-y-2" data-testid="ask-customer-plain">
            <p className="text-xs text-muted-foreground">{t('plainNote')}</p>
            {lines.error && <ErrorText id={linesErrorId}>{errorMessage(lines.error)}</ErrorText>}
            <div aria-live="polite" data-testid="ask-customer-plain-live">
              {lines.data &&
                (lines.data.lines.length === 0 ? (
                  <p className="text-sm font-medium" role="status">
                    {t('none')}
                  </p>
                ) : (
                  <SearchResults slug={slug} result={{ hits: lines.data.lines, hasMore: false, capped: false }} typed={askKeywords(asked, 6).join(' ')} page={1} onPage={() => undefined} />
                ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
