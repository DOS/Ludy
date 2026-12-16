// SPDX-License-Identifier: AGPL-3.0-only
// "Hỏi về các cuộc họp của khách này" (#5980): the question box on a contact's page and a deal's page. It is the box above the meetings list (meeting-ask.tsx, A3 #3161) limited to the meetings linked to this
// party or deal that the member reads: the member's own Vy answers from those transcript lines (the same row security, so a reader sees only the published lines of a meeting they read), every sentence carries a chip
// that opens the transcript at the line it rests on, and code checked each sentence before it got here. The answer lives only in this component's state. With Vy unavailable the same box lists the lines of those
// meetings that hold the question's main words, so the core works with AI off. The member's own Vy is the only model call, and it goes through the same budget meter as the question across meetings.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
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

const READ_ONCE = { staleTime: 60_000, refetchOnWindowFocus: false } as const;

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
  const status = useQuery({ ...orpc.meetings.ask.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const [text, setText] = useState('');
  const [tooShort, setTooShort] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  // The window of the customer's meetings that are read (#9189, A3d): "all" is every linked meeting, as before; the other windows only narrow it and are sent as `window`.
  const [askWindow, setAskWindow] = useState<AskWindow>('all');
  const windowInput = askWindow === 'all' ? {} : { window: askWindow };
  // The question of a plain list, when Vy cannot be asked.
  const [plain, setPlain] = useState<string | null>(null);
  const ask = useMutation({ mutationFn: (question: string): Promise<AskAnswer> => orpc.meetings.ask.ask.call({ question, target, ...windowInput }) });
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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const question = text.trim();
    if (question.length < ASK_QUESTION_MIN) {
      setTooShort(true);
      return;
    }
    setTooShort(false);
    setAsked(question);
    if (blocked === null) {
      setPlain(null);
      ask.mutate(question);
    } else {
      // Vy cannot be asked: the lines of this customer's meetings that hold the question's main words (no model, nothing to approve).
      ask.reset();
      setPlain(question);
    }
  };
  const clear = () => {
    ask.reset();
    setAsked(null);
    setPlain(null);
    setText('');
    setTooShort(false);
  };

  return (
    <section className="space-y-3 rounded-lg border p-3" aria-labelledby={`ask-customer-label-${kind}`} data-testid="meeting-ask-customer">
      <form className="space-y-2" onSubmit={submit}>
        <div className="max-w-2xl space-y-1">
          <Label id={`ask-customer-label-${kind}`} htmlFor={`ask-customer-input-${kind}`}>
            {t('label')}
          </Label>
          <Textarea
            id={`ask-customer-input-${kind}`}
            aria-describedby={`ask-customer-hint-${kind}`}
            rows={2}
            maxLength={ASK_QUESTION_MAX}
            placeholder={t('placeholder')}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Label htmlFor={`ask-customer-window-${kind}`} className="text-xs">
            {t('window')}
          </Label>
          <NativeSelect
            id={`ask-customer-window-${kind}`}
            value={askWindow}
            disabled={ask.isPending || (plain !== null && lines.isFetching)}
            onChange={(e) => {
              // The answer on screen is for the window it was asked in: a new window clears it, and the question typed stays.
              setAskWindow(e.target.value as AskWindow);
              ask.reset();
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
          <Button type="submit" loading={ask.isPending || (plain !== null && lines.isFetching)} disabled={ask.isPending || (plain !== null && lines.isFetching)}>
            {blocked === null ? ta('submit') : ta('submitSearch')}
          </Button>
          {asked !== null && (
            <Button type="button" variant="ghost" onClick={clear}>
              {ta('clear')}
            </Button>
          )}
          {blocked !== null && (
            <span className="text-xs text-muted-foreground" role="status" data-testid="ask-customer-blocked">
              {ta(`blocked.${blocked}`)}
            </span>
          )}
          {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{ta('estimate', { cost: f.aiAmount(cost) })}</span>}
        </div>
      </form>
      <p id={`ask-customer-hint-${kind}`} className="text-xs text-muted-foreground">
        {t('hint')}
      </p>
      <div aria-live="polite" className="space-y-2">
        {tooShort && <ErrorText>{ta('tooShort', { min: String(ASK_QUESTION_MIN) })}</ErrorText>}
        {ask.isPending && <p className="text-xs">{ta('running')}</p>}
        {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
        {ask.data && asked !== null && <AskResult slug={slug} answer={ask.data} typed={askKeywords(asked, 6).join(' ')} />}
        {asked !== null && (ask.data?.meetingsCut === true || (plain !== null && lines.data?.cut === true)) && <AskCutNote />}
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
