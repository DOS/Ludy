// SPDX-License-Identifier: AGPL-3.0-only
// @Vy Schedule & Deadline Risk Panel for Project Calendar View (Wave 19C Slice 3, Refs #8920, #8915).
// Consumes orpc.projects.scheduleAssist, works 100% deterministically when AI is off, and requires explicit
// human click on Apply before updating any task date (never auto-applies).
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  ProjectScheduleAssistFallbackReason,
  ProjectScheduleAssistResult,
  ProjectScheduleAssistSuggestion,
  ProjectScheduleRiskKind,
  ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Spinner } from '@ludy/ui/components/spinner';
import { taskDueDay } from '../../lib/agents.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { formatCalendarDateShort } from '../../lib/project-calendar.ts';
import { taskTitleText } from '../../lib/task-title.ts';
import { ErrorText } from '../ui.tsx';

export interface ProjectScheduleAssistPanelProps {
  projectId: string;
  today: string;
  timeZone: string;
  open: boolean;
  onClose: () => void;
  canWrite: boolean;
  tasksById: ReadonlyMap<string, ProjectTaskCard>;
  applyingTaskId: string | null;
  appliedSuggestionKeys?: ReadonlySet<string> | undefined;
  onRefresh?: (() => void) | undefined;
  onApplySuggestion: (suggestion: ProjectScheduleAssistSuggestion) => void;
  /** Optional preloaded result for deterministic unit/SSR testing. */
  initialResult?: ProjectScheduleAssistResult | null | undefined;
}

const RISK_BADGE_VARIANT: Record<ProjectScheduleRiskKind, 'destructive' | 'warning' | 'brand' | 'secondary'> = {
  overdue: 'destructive',
  milestone_slip: 'warning',
  day_overload: 'brand',
  unscheduled_urgent: 'warning',
};

function fallbackNoticeKey(
  reason: ProjectScheduleAssistFallbackReason | undefined,
):
  | 'calendar.vyAssist.deterministicAiOff'
  | 'calendar.vyAssist.deterministicBudget'
  | 'calendar.vyAssist.deterministicRefused'
  | 'calendar.vyAssist.deterministicUnavailable' {
  if (reason === 'ai_off') return 'calendar.vyAssist.deterministicAiOff';
  if (reason === 'budget_exceeded') return 'calendar.vyAssist.deterministicBudget';
  if (reason === 'leak_refused') return 'calendar.vyAssist.deterministicRefused';
  return 'calendar.vyAssist.deterministicUnavailable';
}

export function ProjectScheduleAssistPanel({
  projectId,
  today,
  timeZone,
  open,
  onClose,
  canWrite,
  tasksById,
  applyingTaskId,
  appliedSuggestionKeys,
  onRefresh,
  onApplySuggestion,
  initialResult,
}: ProjectScheduleAssistPanelProps) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const query = useQuery({
    ...orpc.projects.scheduleAssist.queryOptions({
      input: { projectId, today, locale },
    }),
    enabled: open && initialResult === undefined,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const wasOpenRef = useRef(open);
  useEffect(() => {
    const reopened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (reopened && initialResult === undefined && query.isFetched) {
      onRefresh?.();
      void query.refetch();
    }
  }, [open, initialResult, query.isFetched, query.refetch, onRefresh]);

  if (!open) return null;

  const result = initialResult !== undefined ? initialResult : (query.data ?? null);
  const loading = initialResult === undefined && query.isPending;
  const fetching = initialResult === undefined && query.isFetching;
  const error = initialResult === undefined ? query.error : null;

  return (
    <Card
      data-testid="project-schedule-assist-panel"
      className="space-y-3 border-primary/25 bg-card p-3.5 sm:p-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="size-4 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">{t('calendar.vyAssist.title')}</h2>
            {result?.source === 'ai' && (
              <Badge variant="brand" data-testid="schedule-assist-source-ai">
                {t('calendar.vyAssist.sourceAi')}
              </Badge>
            )}
            {result?.source === 'deterministic' && (
              <Badge variant="outline" data-testid="schedule-assist-source-deterministic">
                {t('calendar.vyAssist.sourceDeterministic')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('calendar.vyAssist.subtitle')}</p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {initialResult === undefined && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={fetching}
              onClick={() => {
                onRefresh?.();
                void query.refetch();
              }}
              data-testid="schedule-assist-refresh"
              className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-8"
            >
              <ProjectIcon name="repeat" className="size-3.5" />
              <span>{t('calendar.vyAssist.refresh')}</span>
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={tc('close')}
            data-testid="schedule-assist-close"
            className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
          >
            <ProjectIcon name="remove" className="size-4" />
          </Button>
        </div>
      </div>

      {loading && (
        <div
          data-testid="schedule-assist-loading"
          role="status"
          className="flex items-center gap-2 py-4 text-xs text-muted-foreground"
        >
          <Spinner className="size-4" />
          <span>{t('calendar.vyAssist.loading')}</span>
        </div>
      )}

      {error && (
        <div className="space-y-2">
          <ErrorText>{errorMessage(error)}</ErrorText>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void query.refetch()}
            className="min-h-11 text-xs md:min-h-8"
          >
            {tc('retry')}
          </Button>
        </div>
      )}

      {result && !loading && (
        <div className="space-y-3">
          {result.tainted && (
            <Alert
              data-testid="schedule-assist-tainted-notice"
              className="border-proposal/35 bg-proposal/10 py-2.5"
            >
              <ProjectIcon name="sparkles" className="size-4 text-proposal" />
              <AlertDescription className="text-xs text-foreground">
                {t('calendar.vyAssist.taintedNotice')}
              </AlertDescription>
            </Alert>
          )}

          {result.source === 'deterministic' && result.fallbackReason !== undefined && (
            <Alert
              data-testid="schedule-assist-deterministic-notice"
              className="border-border bg-muted/40 py-2.5"
            >
              <ProjectIcon name="calendar" className="size-4 text-muted-foreground" />
              <AlertDescription className="text-xs text-foreground">
                {t(fallbackNoticeKey(result.fallbackReason))}
              </AlertDescription>
            </Alert>
          )}

          <p data-testid="schedule-assist-summary" className="text-sm leading-relaxed text-foreground">
            {result.summary}
          </p>

          <div
            data-testid="schedule-assist-counts"
            className="flex flex-wrap items-center gap-1.5"
            role="list"
            aria-label={t('calendar.vyAssist.countsLabel')}
          >
            <Badge
              role="listitem"
              variant={result.counts.overdue > 0 ? 'destructive' : 'outline'}
              data-testid="schedule-assist-count-overdue"
              className="tabular-nums"
            >
              {t('calendar.vyAssist.countOverdue', { count: String(result.counts.overdue) })}
            </Badge>
            <Badge
              role="listitem"
              variant={result.counts.milestoneSlip > 0 ? 'warning' : 'outline'}
              data-testid="schedule-assist-count-milestone_slip"
              className="tabular-nums"
            >
              {t('calendar.vyAssist.countMilestoneSlip', { count: String(result.counts.milestoneSlip) })}
            </Badge>
            <Badge
              role="listitem"
              variant={result.counts.dayOverload > 0 ? 'brand' : 'outline'}
              data-testid="schedule-assist-count-day_overload"
              className="tabular-nums"
            >
              {t('calendar.vyAssist.countDayOverload', { count: String(result.counts.dayOverload) })}
            </Badge>
            <Badge
              role="listitem"
              variant={result.counts.unscheduledUrgent > 0 ? 'warning' : 'outline'}
              data-testid="schedule-assist-count-unscheduled_urgent"
              className="tabular-nums"
            >
              {t('calendar.vyAssist.countUnscheduledUrgent', {
                count: String(result.counts.unscheduledUrgent),
              })}
            </Badge>
          </div>

          {result.suggestions.length === 0 ? (
            <p
              data-testid="schedule-assist-empty"
              className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-4 text-center text-xs text-muted-foreground"
            >
              {t('calendar.vyAssist.empty')}
            </p>
          ) : (
            <ul className="space-y-2" data-testid="schedule-assist-suggestions">
              {result.suggestions.map((suggestion) => {
                const liveTask = tasksById.get(suggestion.taskId);
                const locked = Boolean(liveTask?.checkedOut);
                const liveDueDay = liveTask ? taskDueDay(liveTask.due, timeZone) : '';
                const suggestionKey = `${suggestion.taskId}:${suggestion.suggestedDue}`;
                const alreadyApplied =
                  Boolean(appliedSuggestionKeys?.has(suggestionKey)) ||
                  (liveDueDay !== '' && liveDueDay === suggestion.suggestedDue);
                const isApplying = applyingTaskId === suggestion.taskId;
                const displayTitle = taskTitleText({
                  title: liveTask?.title ?? suggestion.taskTitle,
                  tainted: liveTask?.tainted ?? result.tainted,
                });
                const currentLabel = suggestion.currentDue
                  ? formatCalendarDateShort(suggestion.currentDue, locale)
                  : t('calendar.unscheduledBadge');
                const suggestedLabel = formatCalendarDateShort(suggestion.suggestedDue, locale);

                return (
                  <li
                    key={`${suggestion.taskId}:${suggestion.riskKind}`}
                    data-testid={`schedule-assist-item-${suggestion.taskId}`}
                    className="flex flex-col gap-2 rounded-lg border border-border bg-background/80 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={RISK_BADGE_VARIANT[suggestion.riskKind]}>
                          {t(`calendar.vyAssist.risk.${suggestion.riskKind}`)}
                        </Badge>
                        <span className="max-w-full truncate text-sm font-medium text-foreground">{displayTitle}</span>
                        {locked && (
                          <Badge variant="outline" className="text-xs">
                            {t('calendar.lockedByAgent')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs font-medium tabular-nums text-muted-foreground">
                        <span>{currentLabel}</span>
                        <span aria-hidden="true" className="mx-1.5">
                          →
                        </span>
                        <span className="text-foreground">{suggestedLabel}</span>
                      </p>
                      <p className="text-xs leading-relaxed text-muted-foreground">{suggestion.reason}</p>
                    </div>

                    <div className="flex shrink-0 items-center">
                      <Button
                        type="button"
                        variant={alreadyApplied ? 'outline' : 'default'}
                        size="sm"
                        loading={isApplying}
                        disabled={!canWrite || locked || isApplying || alreadyApplied}
                        onClick={() => onApplySuggestion(suggestion)}
                        data-testid={`schedule-assist-apply-${suggestion.taskId}`}
                        className="min-h-11 w-full gap-1.5 px-3 text-xs sm:w-auto md:min-h-8"
                      >
                        {isApplying ? (
                          <span>{t('calendar.vyAssist.applying')}</span>
                        ) : alreadyApplied ? (
                          <>
                            <ProjectIcon name="check" className="size-3.5" />
                            <span>{t('calendar.vyAssist.applied')}</span>
                          </>
                        ) : (
                          <span>{t('calendar.vyAssist.apply')}</span>
                        )}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </Card>
  );
}
