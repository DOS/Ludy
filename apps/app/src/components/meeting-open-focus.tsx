// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab of /meetings (#8899): one button. A click has the member's own Vy pick at most five of the open rows the member reads (the first 50 of the list, with the filters the tab
// shows), each with a one-line reason built from the row's own facts and checked by code. With AI off, the budget spent, or no pick that holds up, the same button shows the code-built top five instead (overdue first, then
// the nearest due date, then the ones nobody holds), and the panel says which of the two it is. Rows with a contact detail are not given to Vy. The answer lives only in this component's state: nothing is stored.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { OpenFocusAnswer, OpenFocusAsk } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

export function MeetingOpenFocus({ slug, ask }: { slug: string; ask: OpenFocusAsk }) {
  const t = useTranslations('meetings.openFocus');
  const panelId = useId();
  const pick = useMutation({ mutationFn: (): Promise<OpenFocusAnswer> => orpc.meetings.openFocus.pick.call(ask) });
  return (
    <div className="space-y-2" data-testid="open-focus">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={pick.isPending} disabled={pick.isPending} aria-controls={panelId} onClick={() => pick.mutate()} data-testid="open-focus-run">
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
      </div>
      <div id={panelId} aria-live="polite" className="space-y-2" data-testid="open-focus-live">
        {pick.isPending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {pick.error && <ErrorText>{errorMessage(pick.error)}</ErrorText>}
        {pick.data && <OpenFocusResult slug={slug} answer={pick.data} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the picks, each with its row's own facts and Vy's reason when Vy made the pick, and what the answer says about itself (who ordered them, why code did, what was left out).
export function OpenFocusResult({ slug, answer }: { slug: string; answer: OpenFocusAnswer }) {
  const t = useTranslations('meetings.openFocus');
  const f = useFormat();
  return (
    <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="open-focus-panel" data-by={answer.by}>
      {answer.picks.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="open-focus-none">
          {t('none')}
        </p>
      ) : (
        <>
          <p className="text-sm font-semibold" data-testid="open-focus-by">
            {answer.by === 'vy' ? t('byVy') : t('byRules')}
          </p>
          {answer.by === 'rules' && (
            <p className="text-xs text-muted-foreground" data-testid="open-focus-rules">
              {t('rulesHint')}
              {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
            </p>
          )}
          <ol className="space-y-2">
            {answer.picks.map((pick, index) => (
              <li key={pick.id} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="open-focus-pick" data-overdue={pick.overdue ? 'true' : 'false'}>
                <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words font-medium text-foreground">
                    <span className="tabular-nums text-muted-foreground">{`${index + 1}. `}</span>
                    {pick.title}
                  </p>
                  {pick.overdue && (
                    <Badge variant="destructive" className="shrink-0" data-testid="open-focus-overdue">
                      {t('overdue')}
                    </Badge>
                  )}
                </div>
                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {pick.whenDate !== null && (
                    <span className={pick.overdue ? 'font-medium text-destructive tabular-nums' : 'tabular-nums'} data-testid="open-focus-due">
                      {t('dueDate', { date: f.date(pick.whenDate) })}
                    </span>
                  )}
                  {!pick.assigned && (
                    <Badge variant="secondary" data-testid="open-focus-unassigned">
                      {t('unassigned')}
                    </Badge>
                  )}
                  <Link
                    to="/$slug/meetings/$id"
                    params={{ slug, id: pick.meetingId }}
                    className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                    data-testid="open-focus-meeting-link"
                  >
                    {t('openMeeting', { title: pick.meetingTitle })}
                  </Link>
                </div>
                {pick.reason !== null && (
                  <p className="text-xs text-foreground" data-testid="open-focus-reason">
                    {pick.reason}
                  </p>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
      {answer.more && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-more">
          {t('more', { count: answer.rows })}
        </p>
      )}
      {answer.offered < answer.rows && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-contact">
          {t('contactSkipped', { count: answer.rows - answer.offered })}
        </p>
      )}
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="open-focus-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
