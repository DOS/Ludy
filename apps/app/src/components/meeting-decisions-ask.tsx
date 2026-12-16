// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi Vy về các quyết định" (Meetings #6257, slice 2): the grounded ask box above the decision register search form.
// Reuses `orpc.meetings.ask.status` and `useAiAvailability('meetings')`, hides when AI is off or there is no model (the register search below works with AI off),
// renders an accessible `AiActionButton` with status text when forbidden/paused/budget-spent, passes active register scope filters through to `orpc.meetings.decisions.ask`,
// and shows plain-text sentences with `/$slug/meetings/$id` citation chips (44px touch targets on mobile) plus `none`/`failed` plain decision hits fallback.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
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

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;
const LOW_PERCENT_LEFT = 15;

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

export function DecisionAskResult({ slug, answer }: { slug: string; answer: DecisionAskAnswer }) {
  const t = useTranslations('meetings.decisions.ask');
  const td = useTranslations('meetings.decisions');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  if (answer.state === 'answered') {
    return (
      <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="decision-ask-answer">
        <p className="text-sm font-semibold">{ta('answerTitle')}</p>
        <ol className="space-y-3">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="decision-ask-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              <div className="flex flex-wrap gap-1">
                {sentence.sources.map((place) => {
                  const source = answer.sources[place];
                  return source ? <DecisionChip key={`${index}-${place}`} slug={slug} source={source} /> : null;
                })}
              </div>
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid={answer.state === 'failed' ? 'decision-ask-failed' : 'decision-ask-none'}>
      {answer.state === 'failed' ? <ErrorText>{`${ta('failed')} ${ta(`codes.${failureKey(answer.errorCode)}`)}`}</ErrorText> : <p className="text-sm font-medium">{t('none')}</p>}
      {answer.hits.length > 0 && (
        <>
          <p className="text-xs text-muted-foreground">{t('noneHits')}</p>
          <ul className="divide-y rounded-lg border border-border bg-card" data-testid="decision-ask-hits">
            {answer.hits.map((hit) => (
              <li key={`${hit.meetingId}:${hit.position}`} className="space-y-1 p-3" data-testid="decision-ask-hit">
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
  const t = useTranslations('meetings.decisions.ask');
  const td = useTranslations('meetings.decisions');
  const ta = useTranslations('meetings.ask');
  const f = useFormat();
  const blockedId = useId();
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [dateInvalid, setDateInvalid] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const ask = useMutation({
    mutationFn: (question: string): Promise<DecisionAskAnswer> =>
      orpc.meetings.decisions.ask.call({ question, ...decisionScope(filters) }),
  });

  // The answer is about the scope it was asked under (#7572): when a scope filter changes, it goes, with the question it answered, so it never stands beside another register.
  // The question goes while rendering, so no frame shows the old answer beside the new filters; the mutation is reset right after the render commits.
  const scopeKey = JSON.stringify(decisionScope(filters));
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (scopeKey !== prevScopeKey) {
    setPrevScopeKey(scopeKey);
    setAsked(null);
  }
  const lastResetScope = useRef(scopeKey);
  useEffect(() => {
    if (lastResetScope.current === scopeKey) return;
    lastResetScope.current = scopeKey;
    ask.reset();
  }, [scopeKey, ask]);

  const blocked = askBlocked(status.data, ai.status);
  if (!status.data || blocked === 'off' || blocked === 'noModel') return null;

  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  const left = ai.percent != null ? Math.max(0, 100 - ai.percent) : null;
  const hasScope = Object.keys(decisionScope(filters)).length > 0;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (blocked !== null) return;
    const question = text.trim();
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    if (filters.from !== '' && filters.to !== '' && filters.from > filters.to) {
      setTooShort(false);
      setDateInvalid(true);
      return;
    }
    setTooShort(false);
    setDateInvalid(false);
    setAsked(question);
    ask.mutate(question);
  };

  const clear = () => {
    ask.reset();
    setAsked(null);
    setText('');
    setTooShort(false);
    setDateInvalid(false);
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="meeting-decisions-ask">
      <form className="space-y-2" onSubmit={submit}>
        <div className="space-y-1">
          <Label id="decision-ask-label" htmlFor="decision-ask-input">
            {t('label')}
          </Label>
          <Textarea
            id="decision-ask-input"
            aria-describedby="decision-ask-hint"
            rows={2}
            maxLength={ASK_QUESTION_MAX}
            placeholder={t('placeholder')}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AiActionButton
            aiModule="meetings"
            type="submit"
            variant="secondary"
            className="max-md:min-h-11"
            loading={ask.isPending}
            disabled={ask.isPending}
            blockedReason={blocked !== null ? ta(`blocked.${blocked}`) : null}
            {...(blocked !== null ? { blockedReasonId: blockedId } : {})}
            data-testid="decision-ask-submit"
          >
            {t('submit')}
          </AiActionButton>
          {asked !== null && (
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
            <span className={left <= LOW_PERCENT_LEFT ? 'text-xs text-warning' : 'text-xs text-muted-foreground'} data-testid="decision-ask-budget">
              {ta(left <= LOW_PERCENT_LEFT ? 'budgetLow' : 'budgetLeft', { left: String(left) })}
            </span>
          )}
        </div>
      </form>
      <p id="decision-ask-hint" className="text-xs text-muted-foreground">
        {hasScope ? `${t('hint')} ${t('scopedHint')}` : t('hint')}
      </p>
      <div aria-live="polite" className="space-y-2">
        {tooShort && <ErrorText>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {dateInvalid && <ErrorText>{td('dateOrder')}</ErrorText>}
        {ask.isPending && <p className="text-xs">{t('running')}</p>}
        {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
        {ask.data && asked !== null && <DecisionAskResult slug={slug} answer={ask.data} />}
      </div>
    </div>
  );
}
