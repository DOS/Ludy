// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi về các cuộc họp của khách này" (#5980; Workbench #9875): the question box on a contact's page and a deal's page. It is the box above the meetings list (meeting-ask.tsx, A3 #3161) limited to the meetings linked to this
// party or deal that the member reads: the member's own Vy answers from those transcript lines (the same row security, so a reader sees only the published lines of a meeting they read), every sentence carries a chip
// that opens the transcript at the line it rests on, and code checked each sentence before it got here. The answer lives only in this component's state. With Vy unavailable the same box lists the lines of those
// meetings that hold the question's main words, so the core works with AI off. The member's own Vy is the only model call, and it goes through the same budget meter as the question across meetings.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ASK_MEETINGS_MAX, ASK_QUESTION_MAX, ASK_QUESTION_MIN, ASK_WINDOWS, askKeywords, type AskAnswer, type AskTarget, type AskWindow } from '@ludy/kernel-contract';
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

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const ASK_CUSTOMER_STARTERS = getAskStarters('customer');

/**
 * The box in an Inbox thread's side panel (#5980 step 2, #8164): the same box, asked about the customer this thread is linked to. It sends the conversation id only; the server finds the thread's customer and
 * answers from nothing unless the caller reads the thread and the customer is verified (a contact a person linked and a verified sender, never unverified email, bio inquiry, or lead), so a thread that does
 * not qualify gets "no lines" even if this box were shown. The panel shows it only for such a thread, and only when the customer has at least one meeting this member reads, as on the contact page.
 */
export function MeetingAskThread({ conversationId, partyId }: { conversationId: string; partyId: string }) {
  // The server answers owners, admins and members only: a viewer gets no list and no box.
  const org = useQuery(orpc.org.get.queryOptions());
  const allowed = org.data !== undefined && org.data.role !== 'viewer';
  const meetings = useQuery({ ...orpc.meetings.links.byTarget.queryOptions({ input: { kind: 'party', targetId: partyId } }), enabled: allowed, ...READ_ONCE });
  if (!allowed || (meetings.data?.length ?? 0) === 0) return null;
  return <MeetingAskCustomer kind="thread" targetId={conversationId} />;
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

export function MeetingAskCustomer({ kind, targetId }: AskTarget) {
  const t = useTranslations('meetings.askCustomer');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const target: AskTarget = { kind, targetId };
  const targetKey = `${kind}:${targetId}`;
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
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

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const activeTargetKeyRef = useRef(targetKey);

  const ask = useMutation({
    mutationFn: ({ question, target: reqTarget, window }: { question: string; target: AskTarget; window: AskWindow }): Promise<AskAnswer> =>
      orpc.meetings.ask.ask.call({ question, target: reqTarget, ...(window === 'all' ? {} : { window }) }),
  });
  const { reset: resetAsk } = ask;

  // Reset immediately during render when switching customer/deal/thread so no frame leaks answers or draft text across entities.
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
    };
  }, []);

  useEffect(() => {
    if (activeTargetKeyRef.current === targetKey) return;
    activeTargetKeyRef.current = targetKey;
    reqSeqRef.current += 1;
    setAnswerState(null);
    setAskError(null);
    setPendingState(null);
    resetAsk();
  }, [targetKey, resetAsk]);

  const windowInput = askWindow === 'all' ? {} : { window: askWindow };
  const lines = useQuery({
    ...orpc.meetings.ask.lines.queryOptions({ input: { question: plain ?? '-'.repeat(ASK_QUESTION_MIN), target, ...windowInput } }),
    enabled: plain !== null,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  // Nothing shows before the server has answered (a deployment whose API does not know the box would show nothing, not a broken form). Every hook is above this line.
  if (!status.data) return null;

  const blocked = askBlocked(status.data, ai.status);
  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  const left = ai.percent != null ? Math.max(0, 100 - ai.percent) : null;
  const charCount = getAskCharCountState(text, ASK_QUESTION_MAX);

  const visibleAnswer = answerState !== null && answerState.targetKey === targetKey ? answerState.answer : null;
  const visibleError = askError !== null && askError.targetKey === targetKey ? askError.error : null;
  const isAskPending = pendingState !== null && pendingState.targetKey === targetKey;
  const isBusy = isAskPending || (plain !== null && lines.isFetching);

  const runQuestion = (rawQuestion: string) => {
    const question = rawQuestion.trim();
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    const reqTargetKey = targetKey;
    const reqTarget: AskTarget = { kind, targetId };
    const seq = ++reqSeqRef.current;
    if (blocked === null) {
      setPlain(null);
      setAnswerState(null);
      setAskError(null);
      setPendingState({ targetKey: reqTargetKey, seq });
      ask.mutate(
        { question, target: reqTarget, window: askWindow },
        {
          onSuccess: (data) => {
            if (!mountedRef.current || reqSeqRef.current !== seq || activeTargetKeyRef.current !== reqTargetKey) return;
            setPendingState(null);
            setAnswerState({ targetKey: reqTargetKey, answer: data });
          },
          onError: (err) => {
            if (!mountedRef.current || reqSeqRef.current !== seq || activeTargetKeyRef.current !== reqTargetKey) return;
            setPendingState(null);
            setAskError({ targetKey: reqTargetKey, error: err });
          },
        },
      );
    } else {
      // Vy cannot be asked: the lines of this customer's meetings that hold the question's main words (no model, nothing to approve).
      ask.reset();
      setPendingState(null);
      setAnswerState(null);
      setAskError(null);
      setPlain(question);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    runQuestion(text);
  };

  const clear = () => {
    reqSeqRef.current += 1;
    ask.reset();
    setPendingState(null);
    setAnswerState(null);
    setAskError(null);
    setAsked(null);
    setPlain(null);
    setText('');
    setTooShort(false);
  };

  const hasContentOrResult =
    text.length > 0 || asked !== null || plain !== null || tooShort || visibleAnswer !== null || visibleError !== null;

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSubmitAskShortcut(e)) {
      e.preventDefault();
      if (!isBusy) runQuestion(text);
      return;
    }
    if (shouldClearAskOnEscape(e, hasContentOrResult)) {
      e.preventDefault();
      e.stopPropagation();
      clear();
    }
  };

  const hintId = `ask-customer-hint-${kind}`;
  const shortcutHintId = `ask-customer-shortcut-hint-${kind}`;
  const counterId = `ask-customer-counter-${kind}`;
  const describedBy = charCount.visible ? `${hintId} ${shortcutHintId} ${counterId}` : `${hintId} ${shortcutHintId}`;

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby={`ask-customer-label-${kind}`} data-testid="meeting-ask-customer">
      <form className="space-y-2" onSubmit={submit}>
        <div className="max-w-2xl space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Label id={`ask-customer-label-${kind}`} htmlFor={`ask-customer-input-${kind}`}>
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
          <Textarea
            id={`ask-customer-input-${kind}`}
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
                const starterQuestion = t(`workbench.${starter.questionKey}`);
                setText(starterQuestion);
                runQuestion(starterQuestion);
              }}
              data-testid={`ask-customer-starter-${starter.id}`}
            >
              {t(`workbench.${starter.labelKey}`)}
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={`ask-customer-window-${kind}`} className="text-xs">
            {t('window')}
          </Label>
          <NativeSelect
            id={`ask-customer-window-${kind}`}
            className="max-md:min-h-11"
            value={askWindow}
            disabled={isBusy}
            onChange={(e) => {
              // The answer on screen is for the window it was asked in: a new window clears it, and the question typed stays.
              reqSeqRef.current += 1;
              setAskWindow(e.target.value as AskWindow);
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
          <Button type="submit" className="max-md:min-h-11" loading={isBusy} disabled={isBusy}>
            {blocked === null ? ta('submit') : ta('submitSearch')}
          </Button>
          {(asked !== null || text.length > 0 || tooShort) && (
            <Button type="button" variant="ghost" className="max-md:min-h-11" onClick={clear} data-testid="ask-customer-clear">
              {ta('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="ask-customer-blocked">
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
      <div aria-live="polite" className="space-y-2">
        {tooShort && <ErrorText>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {isAskPending && <p className="text-xs">{ta('running')}</p>}
        {visibleError !== null && <ErrorText>{errorMessage(visibleError)}</ErrorText>}
        {visibleAnswer !== null && asked !== null && <AskResult slug={slug} answer={visibleAnswer} typed={askKeywords(asked, 6).join(' ')} question={asked} />}
        {asked !== null && (visibleAnswer?.meetingsCut === true || (plain !== null && lines.data?.cut === true)) && <AskCutNote />}
        {plain !== null && asked !== null && (
          <div className="space-y-2" data-testid="ask-customer-plain">
            <p className="text-xs text-muted-foreground">{t('plainNote')}</p>
            {lines.error && <ErrorText>{errorMessage(lines.error)}</ErrorText>}
            {lines.data &&
              (lines.data.lines.length === 0 ? (
                <p className="text-sm font-medium">{t('none')}</p>
              ) : (
                <SearchResults slug={slug} result={{ hits: lines.data.lines, hasMore: false, capped: false }} typed={askKeywords(asked, 6).join(' ')} page={1} onPage={() => undefined} />
              ))}
          </div>
        )}
      </div>
    </section>
  );
}
