// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt tiến độ" on the project's meetings card (#9051, #9772): one button. A click has the member's own Vy write the status of the project from the published minutes of its meetings of the last 30 days that the member
// reads: at most four points of what was decided and four of what may be at risk, every one checked by code against the facts it cites; the number of meetings behind a point is counted by code from those citations.
// What is still open is code's, in every answer (the published action items still open of those meetings). With AI off, the budget spent, or no point that holds up, the same button shows the code-only timeline of the
// published decisions of each meeting instead. Facts with a contact detail are not given to Vy and are not shown. The answer lives only in this component's state: nothing is stored.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_STATUS_FACTS_MAX,
  type ProjectStatusAnswer,
  type ProjectStatusPoint,
  type ProjectStatusRow,
  type ProjectStatusStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  PROJECT_STATUS_RULES_SECTIONS,
  PROJECT_STATUS_VY_SECTIONS,
  countProjectStatusRowItems,
  filterProjectStatusPoints,
  filterProjectStatusRows,
  formatProjectStatusReport,
  projectStatusSearchableCount,
  type ProjectStatusSection,
} from '../lib/meeting-rollups-workbench.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

interface ProjectStatusRunVars {
  projectId: string;
  scope: string;
  epoch: number;
}

// Keyed by `${slug}:${projectId}` so stale answers, filters, active section pills, and copy feedback reset cleanly when switching orgs or projects.
function MeetingProjectStatusPanel({
  projectId,
  slug,
  estimate,
}: {
  projectId: string;
  slug: string;
  estimate: ProjectStatusStatus['estimate'];
}) {
  const t = useTranslations('meetings.projectStatus');
  const panelId = useId();
  const f = useFormat();
  const queryClient = useQueryClient();
  const scope = `${slug}:${projectId}`;

  const mountedRef = useRef(true);
  const scopeRef = useRef(scope);
  const runEpochRef = useRef(0);
  const runLockRef = useRef(false);

  const [prevScope, setPrevScope] = useState(scope);
  const [settled, setSettled] = useState<{ scope: string; answer: ProjectStatusAnswer; seq: number } | null>(null);
  const [runError, setRunError] = useState<{ scope: string; error: unknown } | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  const run = useMutation<ProjectStatusAnswer, unknown, ProjectStatusRunVars>({
    mutationFn: ({ projectId: targetProjectId }): Promise<ProjectStatusAnswer> =>
      orpc.meetings.projectStatus.write.call({ projectId: targetProjectId }),
    onSuccess: (data, vars) => {
      if (!mountedRef.current || scopeRef.current !== vars.scope || runEpochRef.current !== vars.epoch) return;
      setSettled({ scope: vars.scope, answer: data, seq: vars.epoch });
      setRunError(null);
    },
    onError: (err, vars) => {
      if (!mountedRef.current || scopeRef.current !== vars.scope || runEpochRef.current !== vars.epoch) return;
      setSettled(null);
      setRunError({ scope: vars.scope, error: err });
    },
    onSettled: (_data, _error, vars) => {
      if (scopeRef.current === vars.scope && runEpochRef.current === vars.epoch) {
        runLockRef.current = false;
        if (mountedRef.current) {
          setIsRunning(false);
          void queryClient.invalidateQueries({ queryKey: orpc.meetings.projectStatus.status.key() });
        }
      }
    },
  });

  const runResetRef = useRef(run.reset);
  useEffect(() => {
    runResetRef.current = run.reset;
  }, [run.reset]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runEpochRef.current += 1;
      runLockRef.current = false;
    };
  }, []);

  if (prevScope !== scope) {
    setPrevScope(scope);
    setSettled(null);
    setRunError(null);
    setIsRunning(false);
  }

  useEffect(() => {
    if (scopeRef.current === scope) return;
    scopeRef.current = scope;
    runEpochRef.current += 1;
    runLockRef.current = false;
    setSettled(null);
    setRunError(null);
    setIsRunning(false);
    runResetRef.current();
  }, [scope]);

  const activePending = isRunning && prevScope === scope;
  const activeError = runError !== null && runError.scope === scope ? runError : null;
  const activeSettled = settled !== null && settled.scope === scope ? settled : null;

  const handleRun = () => {
    if (!mountedRef.current) return;
    if (scopeRef.current !== scope) {
      scopeRef.current = scope;
      runEpochRef.current += 1;
      runLockRef.current = false;
    }
    if (runLockRef.current || activePending) return;
    runLockRef.current = true;
    const epoch = ++runEpochRef.current;
    setSettled(null);
    setRunError(null);
    setIsRunning(true);
    run.mutate({ projectId, scope, epoch });
  };

  return (
    <div className="space-y-2 border-t pt-3" data-testid="project-status">
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" loading={activePending} disabled={activePending} aria-controls={panelId} onClick={handleRun} data-testid="project-status-run">
          {t('submit')}
        </Button>
        <span className="text-xs text-muted-foreground">{t('hint')}</span>
        {estimate !== null && (
          <span className="text-xs text-muted-foreground" data-testid="project-status-estimate">
            {estimate.cost !== null ? t('estimate', { cost: f.aiAmount(estimate.cost) }) : t('estimateTokens', { tokens: f.number(estimate.inputTokens + estimate.outputTokens) })}
          </span>
        )}
      </div>
      <div id={panelId} aria-live="polite" aria-busy={activePending} className="space-y-2" data-testid="project-status-live">
        {activePending && <p className="text-xs text-muted-foreground">{t('running')}</p>}
        {activeError !== null && <ErrorText>{errorMessage(activeError.error)}</ErrorText>}
        {activeSettled !== null && <ProjectStatusResult key={activeSettled.seq} slug={slug} answer={activeSettled.answer} />}
      </div>
    </div>
  );
}

export function MeetingProjectStatus({ projectId, slug }: { projectId: string; slug: string }) {
  // What one run is expected to cost, when Vy may be asked now: the button works with AI off too (the code-only blocks), so this only adds the figure.
  const status = useQuery({ ...orpc.meetings.projectStatus.status.queryOptions({ input: {} }), ...READ_ONCE });
  const estimate = status.data?.enabled === true ? status.data.estimate : null;
  return <MeetingProjectStatusPanel key={`${slug}:${projectId}`} projectId={projectId} slug={slug} estimate={estimate} />;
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

function ProjectStatusResultBody({ slug, answer }: { slug: string; answer: ProjectStatusAnswer }) {
  const t = useTranslations('meetings.projectStatus');
  const f = useFormat();
  const [activeSection, setActiveSection] = useState<ProjectStatusSection>('all');
  const [filterQuery, setFilterQuery] = useState('');
  const composingRef = useRef(false);
  const copy = useCopyFeedback(copyInsightsText);

  const none = answer.meetings === 0;
  const showFilter = !none && projectStatusSearchableCount(answer) >= 2;
  const filteredDecided = answer.by === 'vy' ? filterProjectStatusPoints(answer.decided, filterQuery) : [];
  const filteredRisks = answer.by === 'vy' ? filterProjectStatusPoints(answer.risks, filterQuery) : [];
  const filteredTimeline = answer.by === 'rules' ? filterProjectStatusRows(answer.timeline, filterQuery) : [];
  const filteredOpen = filterProjectStatusRows(answer.open, filterQuery);
  const openItemCount = countProjectStatusRowItems(filteredOpen);

  const sections: readonly ProjectStatusSection[] =
    answer.by === 'vy' ? PROJECT_STATUS_VY_SECTIONS : PROJECT_STATUS_RULES_SECTIONS;

  const showDecided = answer.by === 'vy' && (activeSection === 'all' || activeSection === 'decided');
  const showRisk = answer.by === 'vy' && (activeSection === 'all' || activeSection === 'risk');
  const showTimeline = answer.by === 'rules' && (activeSection === 'all' || activeSection === 'timeline');
  const showOpen = activeSection === 'all' || activeSection === 'open';

  const visibleDecided = showDecided ? filteredDecided : [];
  const visibleRisks = showRisk ? filteredRisks : [];
  const visibleTimeline = showTimeline ? filteredTimeline : [];
  const visibleOpen = showOpen ? filteredOpen : [];
  const visibleTotal = visibleDecided.length + visibleRisks.length + visibleTimeline.length + visibleOpen.length;
  const hasActiveFilter = filterQuery.trim() !== '' || activeSection !== 'all';

  const reportText = none
    ? ''
    : formatProjectStatusReport(answer, {
        visibleDecided,
        visibleRisks,
        visibleTimeline,
        visibleOpen,
        formatDate: (iso) => f.date(iso),
        labels: {
          title: t('reportTitle'),
          heading: answer.by === 'vy' ? t('byVy') : t('byRules'),
          meetingsRead: t('countsMeetings', { count: answer.meetings }),
          decidedHeading: t('blocks.decided'),
          riskHeading: t('blocks.risk'),
          timelineHeading: t('blocks.timeline'),
          openHeading: t('blocks.open'),
          meetingsCount: (count) => t('meetingsCount', { count }),
          more: (count) => t('copyMore', { count }),
          ...(answer.cut ? { cut: t('cut') } : {}),
          ...(answer.dropped > 0 ? { dropped: t('dropped', { count: answer.dropped }) } : {}),
        },
      });

  const sectionLabel = (section: ProjectStatusSection): string => {
    if (section === 'all') {
      const total =
        answer.by === 'vy'
          ? filteredDecided.length + filteredRisks.length + openItemCount
          : filteredTimeline.length + openItemCount;
      return t('sectionAll', { count: total });
    }
    if (section === 'decided') return t('sectionDecided', { count: filteredDecided.length });
    if (section === 'risk') return t('sectionRisk', { count: filteredRisks.length });
    if (section === 'timeline') return t('sectionTimeline', { count: filteredTimeline.length });
    return t('sectionOpen', { count: openItemCount });
  };

  const canCopy = reportText.trim() !== '';

  const handleCopy = () => {
    if (!canCopy) return;
    copy.run(reportText);
  };

  const selectSection = (next: ProjectStatusSection) => {
    if (next === activeSection) return;
    setActiveSection(next);
    copy.reset();
  };

  const updateFilterQuery = (next: string) => {
    if (next === filterQuery) return;
    setFilterQuery(next);
    copy.reset();
  };

  const resetFilters = () => {
    setFilterQuery('');
    setActiveSection('all');
    copy.reset();
  };

  return (
    <div className="space-y-3 rounded-lg border border-border bg-background p-3" data-testid="project-status-panel" data-by={answer.by}>
      {none ? (
        <p className="text-sm text-muted-foreground" data-testid="project-status-none">
          {t('none')}
        </p>
      ) : (
        <>
          <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-semibold" data-testid="project-status-by">
              {answer.by === 'vy' ? t('byVy') : t('byRules')}
            </p>
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={!canCopy}
                onClick={handleCopy}
                data-testid="project-status-copy"
              >
                {copy.state === 'copied' ? t('copiedReport') : t('copyReport')}
              </Button>
              <span role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="project-status-copy-status">
                {copy.state === 'copied' ? t('copiedReportStatus') : copy.state === 'failed' ? t('copyFailed') : null}
              </span>
            </div>
          </div>

          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums" data-testid="project-status-counts">
            <Badge variant="secondary">{t('countsMeetings', { count: answer.meetings })}</Badge>
            {answer.by === 'vy' ? (
              <>
                <Badge variant="outline">{t('countsDecided', { count: filteredDecided.length })}</Badge>
                <Badge variant="outline">{t('countsRisks', { count: filteredRisks.length })}</Badge>
              </>
            ) : (
              <Badge variant="outline">{t('countsTimeline', { count: filteredTimeline.length })}</Badge>
            )}
            <Badge variant="outline">{t('countsOpen', { count: openItemCount })}</Badge>
          </div>

          {answer.by === 'rules' && (
            <p className="text-xs text-muted-foreground" data-testid="project-status-rules">
              {t('rulesHint')}
              {answer.why !== null && ` ${t(`why.${answer.why}`)}`}
            </p>
          )}

          <div role="group" aria-label={t('sectionGroup')} className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5" data-testid="project-status-sections">
            {sections.map((sec) => (
              <Button
                key={sec}
                type="button"
                size="sm"
                variant={activeSection === sec ? 'default' : 'outline'}
                className={PHONE_TARGET}
                aria-pressed={activeSection === sec}
                onClick={() => selectSection(sec)}
                data-testid={`project-status-section-${sec}`}
              >
                {sectionLabel(sec)}
              </Button>
            ))}
          </div>

          {showFilter && (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <Input
                type="search"
                aria-label={t('filterLabel')}
                placeholder={t('filterPlaceholder')}
                value={filterQuery}
                maxLength={200}
                onChange={(e) => updateFilterQuery(e.target.value)}
                onCompositionStart={() => {
                  composingRef.current = true;
                }}
                onCompositionEnd={() => {
                  composingRef.current = false;
                }}
                onBlur={() => {
                  composingRef.current = false;
                }}
                onKeyDown={(e) => {
                  const isComposing = composingRef.current || isImeComposing(e);
                  if (e.key === 'Escape' && !isComposing && filterQuery !== '') {
                    e.preventDefault();
                    updateFilterQuery('');
                  }
                }}
                className="h-8 w-64 max-w-full max-md:min-h-11"
                data-testid="project-status-filter"
              />
              {filterQuery !== '' && (
                <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => updateFilterQuery('')} data-testid="project-status-filter-clear">
                  {t('filterClear')}
                </Button>
              )}
            </div>
          )}

          {hasActiveFilter && visibleTotal === 0 ? (
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid="project-status-filter-empty">
              <span>{t('filterEmpty')}</span>
              <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={resetFilters} data-testid="project-status-filter-reset">
                {t('filterReset')}
              </Button>
            </div>
          ) : !hasActiveFilter ? (
            <>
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
          ) : (
            <>
              <PointList slug={slug} block="decided" points={visibleDecided} />
              <PointList slug={slug} block="risk" points={visibleRisks} />
              <RowList slug={slug} block="timeline" rows={visibleTimeline} />
              <RowList slug={slug} block="open" rows={visibleOpen} />
            </>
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

// The answer from the server's answer alone: Vy's points (each with the meetings its citations name, counted by code), or the code-only timeline of decisions, the still-open items (code's in both cases), and what
// the answer says about itself (who wrote it, why code did, what was left out). Remounts the inner body whenever a new org slug or answer object arrives so filter, active section, and copy feedback reset cleanly.
export function ProjectStatusResult({ slug, answer }: { slug: string; answer: ProjectStatusAnswer }) {
  const [tracked, setTracked] = useState<{ slug: string; answer: ProjectStatusAnswer; gen: number }>({
    slug,
    answer,
    gen: 0,
  });
  if (tracked.slug !== slug || tracked.answer !== answer) {
    setTracked({ slug, answer, gen: tracked.gen + 1 });
  }
  return <ProjectStatusResultBody key={`${slug}:${tracked.gen}`} slug={slug} answer={answer} />;
}
