// SPDX-License-Identifier: AGPL-3.0-only
// "What customers said this month" on the meetings page (#9050): one button. A click has the member's own Vy roll up what customers keep raising across the customer meetings (linked to a customer or a deal) the member
// reads in the last 30 days, from their published minutes: at most six themes, one sentence each, every one checked by code against the facts it cites. The number of meetings behind a theme is counted by code from
// those citations. With AI off, the budget spent, or no theme that holds up, the same button shows the code-only list instead: the tracked words of the organization that the published minutes of each customer meeting
// hold. Facts with a contact detail are not given to Vy. The answer lives only in this component's state: nothing is stored.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { CUSTOMER_VOICE_FACTS_MAX, type CustomerVoiceAnswer } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

export function MeetingCustomerVoice({ slug }: { slug: string }) {
  const t = useTranslations('meetings.customerVoice');
  const panelId = useId();
  const f = useFormat();
  const run = useMutation({ mutationFn: (): Promise<CustomerVoiceAnswer> => orpc.meetings.customerVoice.gather.call({}) });
  // What one run is expected to cost, when Vy may be asked now: the button works with AI off too (the code-only list), so this only adds the figure.
  const status = useQuery({ ...orpc.meetings.customerVoice.status.queryOptions({ input: {} }), ...READ_ONCE });
  const estimate = status.data?.enabled === true ? status.data.estimate : null;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-4" data-testid="customer-voice">
      <h2 className="text-sm font-semibold">{t('title')}</h2>
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={run.isPending} disabled={run.isPending} aria-controls={panelId} onClick={() => run.mutate()} data-testid="customer-voice-run">
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
        {estimate !== null && (
          <span className="text-xs text-muted-foreground" data-testid="customer-voice-estimate">
            {estimate.cost !== null ? t('estimate', { cost: f.aiAmount(estimate.cost) }) : t('estimateTokens', { tokens: f.number(estimate.inputTokens + estimate.outputTokens) })}
          </span>
        )}
      </div>
      <div id={panelId} aria-live="polite" className="space-y-2" data-testid="customer-voice-live">
        {run.isPending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
        {run.data && <CustomerVoiceResult slug={slug} answer={run.data} />}
      </div>
    </div>
  );
}

function MeetingLink({ slug, id, title }: { slug: string; id: string; title: string }) {
  const t = useTranslations('meetings.customerVoice');
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id }}
      className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
      data-testid="customer-voice-meeting-link"
    >
      {t('openMeeting', { title })}
    </Link>
  );
}

// The answer from the server's answer alone: Vy's themes, each with the meetings its citations name (counted by code), or the code-only list of tracked words per customer meeting, and what the answer says about itself
// (who wrote it, why code did, what was left out).
export function CustomerVoiceResult({ slug, answer }: { slug: string; answer: CustomerVoiceAnswer }) {
  const t = useTranslations('meetings.customerVoice');
  const none = answer.by === 'vy' ? answer.themes.length === 0 : answer.meetings === 0;
  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-3" data-testid="customer-voice-panel" data-by={answer.by}>
      {none ? (
        <p className="text-sm text-muted-foreground" data-testid="customer-voice-none">
          {t('none')}
        </p>
      ) : answer.by === 'vy' ? (
        <>
          <p className="text-sm font-semibold" data-testid="customer-voice-by">
            {t('byVy')}
          </p>
          <ol className="space-y-2">
            {answer.themes.map((theme, index) => (
              <li key={`${index}-${theme.text}`} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="customer-voice-theme">
                <p className="whitespace-pre-wrap break-words font-medium text-foreground" data-testid="customer-voice-theme-text">
                  <span className="tabular-nums text-muted-foreground">{`${index + 1}. `}</span>
                  {theme.text}
                </p>
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <Badge variant="secondary" data-testid="customer-voice-count" data-count={theme.count}>
                    {t('meetingsCount', { count: theme.count })}
                  </Badge>
                  {theme.meetings.map((meeting) => (
                    <MeetingLink key={meeting.meetingId} slug={slug} id={meeting.meetingId} title={meeting.title} />
                  ))}
                </div>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
          <p className="text-sm font-semibold" data-testid="customer-voice-by">
            {t('byRules')}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="customer-voice-rules">
            {t('rulesHint')}
            {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
          </p>
          {answer.terms.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="customer-voice-no-terms">
              {t('noTerms')}
            </p>
          ) : (
            <ul className="space-y-2">
              {answer.terms.map((row) => (
                <li key={row.meetingId} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="customer-voice-term-row">
                  <MeetingLink slug={slug} id={row.meetingId} title={row.title} />
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                    {row.hits.map((hit) => (
                      <Badge key={hit.term} variant="outline" data-testid="customer-voice-term-hit">
                        {t('termHit', { term: hit.term, count: hit.count })}
                      </Badge>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {answer.offered < answer.facts && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-not-given">
          {t('notGiven', { count: answer.facts - answer.offered, max: CUSTOMER_VOICE_FACTS_MAX })}
        </p>
      )}
      {answer.cut && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-cut">
          {t('cut')}
        </p>
      )}
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="customer-voice-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
