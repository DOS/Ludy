// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt tiến độ" on the project's meetings card (#9051): one button. A click has the member's own Vy write the status of the project from the published minutes of its meetings of the last 30 days that the member
// reads: at most four points of what was decided and four of what may be at risk, every one checked by code against the facts it cites; the number of meetings behind a point is counted by code from those citations.
// What is still open is code's, in every answer (the published action items still open of those meetings). With AI off, the budget spent, or no point that holds up, the same button shows the code-only timeline of the
// published decisions of each meeting instead. Facts with a contact detail are not given to Vy and are not shown. The answer lives only in this component's state: nothing is stored.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { PROJECT_STATUS_FACTS_MAX, type ProjectStatusAnswer, type ProjectStatusPoint, type ProjectStatusRow } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

export function MeetingProjectStatus({ projectId, slug }: { projectId: string; slug: string }) {
  const t = useTranslations('meetings.projectStatus');
  const panelId = useId();
  const f = useFormat();
  const run = useMutation({ mutationFn: (): Promise<ProjectStatusAnswer> => orpc.meetings.projectStatus.write.call({ projectId }) });
  // What one run is expected to cost, when Vy may be asked now: the button works with AI off too (the code-only blocks), so this only adds the figure.
  const status = useQuery({ ...orpc.meetings.projectStatus.status.queryOptions({ input: {} }), ...READ_ONCE });
  const estimate = status.data?.enabled === true ? status.data.estimate : null;
  return (
    <div className="space-y-2 border-t pt-3" data-testid="project-status">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={run.isPending} disabled={run.isPending} aria-controls={panelId} onClick={() => run.mutate()} data-testid="project-status-run">
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
        {estimate !== null && (
          <span className="text-xs text-muted-foreground" data-testid="project-status-estimate">
            {estimate.cost !== null ? t('estimate', { cost: f.aiAmount(estimate.cost) }) : t('estimateTokens', { tokens: f.number(estimate.inputTokens + estimate.outputTokens) })}
          </span>
        )}
      </div>
      <div id={panelId} aria-live="polite" className="space-y-2" data-testid="project-status-live">
        {run.isPending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {run.error && <ErrorText>{errorMessage(run.error)}</ErrorText>}
        {run.data && <ProjectStatusResult slug={slug} answer={run.data} />}
      </div>
    </div>
  );
}

function MeetingLink({ slug, id, title }: { slug: string; id: string; title: string }) {
  const t = useTranslations('meetings.projectStatus');
  return (
    <Link
      to="/$slug/meetings/$id"
      params={{ slug, id }}
      className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
      data-testid="project-status-meeting-link"
    >
      {t('openMeeting', { title })}
    </Link>
  );
}

// One block of Vy's points, each with the meetings its citations name (counted by code).
function PointList({ slug, block, points }: { slug: string; block: 'decided' | 'risk'; points: readonly ProjectStatusPoint[] }) {
  const t = useTranslations('meetings.projectStatus');
  if (points.length === 0) return null;
  return (
    <section className="space-y-1" aria-label={t(`blocks.${block}`)} data-testid={`project-status-block-${block}`}>
      <h3 className="text-sm font-semibold">{t(`blocks.${block}`)}</h3>
      <ol className="space-y-2">
        {points.map((point, index) => (
          <li key={`${index}-${point.text}`} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid="project-status-point">
            <p className="whitespace-pre-wrap break-words font-medium text-foreground" data-testid="project-status-point-text">
              {point.text}
            </p>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <Badge variant="secondary" data-testid="project-status-count" data-count={point.count}>
                {t('meetingsCount', { count: point.count })}
              </Badge>
              {point.meetings.map((meeting) => (
                <MeetingLink key={meeting.meetingId} slug={slug} id={meeting.meetingId} title={meeting.title} />
              ))}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

// A block of code's: per meeting, the sentences it holds (decisions in the timeline, still-open items), and how many more there are.
function RowList({ slug, block, rows }: { slug: string; block: 'timeline' | 'open'; rows: readonly ProjectStatusRow[] }) {
  const t = useTranslations('meetings.projectStatus');
  const f = useFormat();
  if (rows.length === 0) return null;
  return (
    <section className="space-y-1" aria-label={t(`blocks.${block}`)} data-testid={`project-status-block-${block}`}>
      <h3 className="text-sm font-semibold">{t(`blocks.${block}`)}</h3>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.meetingId} className="space-y-1 rounded-md border border-border p-3 text-sm" data-testid={`project-status-${block}-row`}>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1">
              <MeetingLink slug={slug} id={row.meetingId} title={row.title} />
              <span className="text-xs text-muted-foreground">{f.date(row.heldAt)}</span>
            </div>
            {row.texts.length > 0 && (
              <ul className="list-disc space-y-0.5 pl-5">
                {row.texts.map((text, index) => (
                  <li key={`${index}-${text}`} className="break-words">
                    {text}
                  </li>
                ))}
              </ul>
            )}
            {row.more > 0 && (
              <p className="text-xs text-muted-foreground" data-testid={`project-status-${block}-more`}>
                {t('more', { count: row.more })}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

// The answer from the server's answer alone: Vy's points (each with the meetings its citations name, counted by code), or the code-only timeline of decisions, the still-open items (code's in both cases), and what
// the answer says about itself (who wrote it, why code did, what was left out).
export function ProjectStatusResult({ slug, answer }: { slug: string; answer: ProjectStatusAnswer }) {
  const t = useTranslations('meetings.projectStatus');
  const none = answer.meetings === 0;
  return (
    <div className="space-y-3 rounded-lg border border-border bg-background p-3" data-testid="project-status-panel" data-by={answer.by}>
      {none ? (
        <p className="text-sm text-muted-foreground" data-testid="project-status-none">
          {t('none')}
        </p>
      ) : (
        <>
          <p className="text-sm font-semibold" data-testid="project-status-by">
            {answer.by === 'vy' ? t('byVy') : t('byRules')}
          </p>
          {answer.by === 'rules' && (
            <p className="text-xs text-muted-foreground" data-testid="project-status-rules">
              {t('rulesHint')}
              {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
            </p>
          )}
          {answer.by === 'vy' ? (
            <>
              <PointList slug={slug} block="decided" points={answer.decided} />
              <PointList slug={slug} block="risk" points={answer.risks} />
            </>
          ) : answer.timeline.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="project-status-no-decisions">
              {t('noDecisions')}
            </p>
          ) : (
            <RowList slug={slug} block="timeline" rows={answer.timeline} />
          )}
          {answer.open.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="project-status-no-open">
              {t('noOpen')}
            </p>
          ) : (
            <RowList slug={slug} block="open" rows={answer.open} />
          )}
        </>
      )}
      {answer.offered < answer.facts && (
        <p className="text-xs text-muted-foreground" data-testid="project-status-not-given">
          {t('notGiven', { count: answer.facts - answer.offered, max: PROJECT_STATUS_FACTS_MAX })}
        </p>
      )}
      {answer.cut && (
        <p className="text-xs text-muted-foreground" data-testid="project-status-cut">
          {t('cut')}
        </p>
      )}
      {answer.dropped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="project-status-dropped">
          {t('dropped', { count: answer.dropped })}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t('private')}</p>
    </div>
  );
}
