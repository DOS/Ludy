// SPDX-License-Identifier: AGPL-3.0-only
// Multi-Project Roadmap Gantt on /projects with Month/Quarter zoom, Today marker, health-coded bars, and milestone diamonds (Wave 17E Slice 2, Refs #8341).
import type {
  ProjectHealthStatus,
  ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { VisibilityIcon } from '@ludy/ui/components/visibility-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  PORTFOLIO_HEALTH_OPTIONS,
  computePortfolioGanttBar,
  computePortfolioGanttWindow,
  computePortfolioMilestonePosition,
  type PortfolioGanttZoom,
} from '../../lib/project-portfolio.ts';
import { Empty, ListSkeleton, LoadError } from '../ui.tsx';
import type { PortfolioHealthFilter } from './project-portfolio-view.tsx';

function ganttBarClasses(health: ProjectHealthStatus | null, isDerived: boolean): {
  shell: string;
  fill: string;
} {
  const borderStyle = isDerived ? 'border-dashed' : 'border-solid';
  if (health === 'on_track') {
    return {
      shell: cn('border bg-success/15 border-success/60 text-foreground', borderStyle),
      fill: 'bg-success/30',
    };
  }
  if (health === 'at_risk') {
    return {
      shell: cn('border bg-warning/15 border-warning/60 text-foreground', borderStyle),
      fill: 'bg-warning/30',
    };
  }
  if (health === 'off_track') {
    return {
      shell: cn('border bg-destructive/15 border-destructive/60 text-foreground', borderStyle),
      fill: 'bg-destructive/30',
    };
  }
  return {
    shell: cn('border bg-primary/10 border-primary/50 text-foreground', borderStyle),
    fill: 'bg-primary/25',
  };
}

function memberDisplayName(m: { displayName: string | null; email: string | null; userId: string }): string {
  return m.displayName?.trim() || m.email?.trim() || m.userId.slice(0, 8);
}

function localTodayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ProjectPortfolioGanttProps {
  slug: string;
  data: ProjectPortfolioOverviewResult | undefined;
  isPending: boolean;
  error: unknown;
  isFetching: boolean;
  refetch: () => void;
  healthFilter: PortfolioHealthFilter;
  ownerFilter: string;
  search: string;
  includeArchived: boolean;
  onHealthFilterChange: (next: PortfolioHealthFilter) => void;
  onOwnerFilterChange: (next: string) => void;
  onSearchChange: (next: string) => void;
  onIncludeArchivedChange: (next: boolean) => void;
}

export function ProjectPortfolioGantt({
  slug,
  data,
  isPending,
  error,
  isFetching,
  refetch,
  healthFilter,
  ownerFilter,
  search,
  includeArchived,
  onHealthFilterChange,
  onOwnerFilterChange,
  onSearchChange,
  onIncludeArchivedChange,
}: ProjectPortfolioGanttProps) {
  const t = useTranslations('projects');
  const tp = useTranslations('projects.portfolio');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const [zoom, setZoom] = useState<PortfolioGanttZoom>('month');

  const projects = data?.projects ?? [];
  const owners = data?.owners ?? [];
  const asOfDate = data?.asOfDate ?? localTodayIso();

  const ganttWindow = useMemo(
    () => computePortfolioGanttWindow(projects, asOfDate, zoom, locale),
    [projects, asOfDate, zoom, locale],
  );

  return (
    <div className="space-y-4" data-testid="projects-portfolio-gantt">
      {/* Compact single-row filter + zoom toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect
            value={healthFilter}
            onChange={(e) => onHealthFilterChange(e.target.value as PortfolioHealthFilter)}
            aria-label={tp('filters.healthLabel')}
            className="w-40 [&>select]:min-h-11 md:[&>select]:min-h-9"
            data-testid="gantt-health-filter"
          >
            <NativeSelectOption value="all">{tp('filters.healthAll')}</NativeSelectOption>
            {PORTFOLIO_HEALTH_OPTIONS.map((h) => (
              <NativeSelectOption key={h} value={h}>
                {tp(`health.${h}`)}
              </NativeSelectOption>
            ))}
            <NativeSelectOption value="unset">{tp('health.unset')}</NativeSelectOption>
          </NativeSelect>

          <NativeSelect
            value={ownerFilter}
            onChange={(e) => onOwnerFilterChange(e.target.value)}
            aria-label={tp('filters.ownerLabel')}
            className="w-44 [&>select]:min-h-11 md:[&>select]:min-h-9"
            data-testid="gantt-owner-filter"
          >
            <NativeSelectOption value="">{tp('filters.ownerAll')}</NativeSelectOption>
            {owners.map((owner) => (
              <NativeSelectOption key={owner.userId} value={owner.userId}>
                {memberDisplayName(owner)}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          <div className="w-full sm:w-52">
            <Input
              type="search"
              aria-label={t('searchLabel')}
              placeholder={tp('filters.searchPlaceholder')}
              value={search}
              maxLength={120}
              onChange={(e) => onSearchChange(e.target.value)}
              className="min-h-11 md:min-h-9"
              data-testid="gantt-search-input"
            />
          </div>

          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 text-xs text-muted-foreground md:min-h-9">
            <Checkbox
              checked={includeArchived}
              onCheckedChange={(checked) => onIncludeArchivedChange(checked === true)}
              data-testid="gantt-include-archived"
            />
            <span>{tp('filters.includeArchived')}</span>
          </label>
        </div>

        <div
          className="inline-flex items-center rounded-lg border border-border bg-muted/40 p-0.5"
          role="group"
          aria-label={tp('gantt.zoomLabel')}
          data-testid="gantt-zoom-group"
        >
          <Button
            type="button"
            variant={zoom === 'month' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={zoom === 'month'}
            className="min-h-11 px-3 text-xs md:min-h-8"
            onClick={() => setZoom('month')}
            data-testid="gantt-zoom-month"
          >
            {tp('gantt.zoomMonth')}
          </Button>
          <Button
            type="button"
            variant={zoom === 'quarter' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={zoom === 'quarter'}
            className="min-h-11 px-3 text-xs md:min-h-8"
            onClick={() => setZoom('quarter')}
            data-testid="gantt-zoom-quarter"
          >
            {tp('gantt.zoomQuarter')}
          </Button>
        </div>
      </div>

      {/* Compact legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full bg-success" aria-hidden="true" />
          {tp('health.on_track')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full bg-warning" aria-hidden="true" />
          {tp('health.at_risk')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2.5 rounded-full bg-destructive" aria-hidden="true" />
          {tp('health.off_track')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-4 rounded-sm border border-dashed border-primary/70 bg-primary/10" aria-hidden="true" />
          {tp('gantt.legendDerived')}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2.5 rotate-45 border border-primary bg-background" aria-hidden="true" />
          {tp('gantt.legendMilestone')}
        </span>
      </div>

      {isPending ? (
        <ListSkeleton />
      ) : error ? (
        <LoadError error={error} refetch={refetch} isFetching={isFetching} />
      ) : projects.length === 0 ? (
        <Empty title={tp('emptyTitle')} hint={tp('emptyHint')} />
      ) : (
        <>
          {data?.truncated && (
            <p className="text-xs text-muted-foreground">
              {t('truncated', { count: String(projects.length) })}
            </p>
          )}
          <Card className="overflow-hidden">
            <div
              className="overflow-x-auto"
              tabIndex={0}
              role="region"
              aria-label={tp('gantt.ariaLabel')}
            >
              <div className="min-w-[820px]">
              {/* Header row */}
              <div className="flex border-b border-border bg-muted/30 text-xs font-medium text-muted-foreground">
                <div className="w-64 shrink-0 border-r border-border px-3 py-2.5">
                  {tp('columns.project')}
                </div>
                <div className="relative flex-1" data-testid="gantt-header-buckets">
                  {ganttWindow.buckets.map((bucket) => (
                    <div
                      key={bucket.key}
                      className="absolute inset-y-0 flex items-center border-r border-border/60 px-2 text-xs tabular-nums"
                      style={{ left: `${bucket.leftPct}%`, width: `${bucket.widthPct}%` }}
                      data-testid={`gantt-bucket-${bucket.key}`}
                    >
                      <span className="truncate">{bucket.label}</span>
                    </div>
                  ))}
                  {ganttWindow.todayPct !== null && (
                    <div
                      className="pointer-events-none absolute top-0.5 z-10 -translate-x-1/2 rounded bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground"
                      style={{ left: `${ganttWindow.todayPct}%` }}
                      data-testid="gantt-today-badge"
                    >
                      {tp('gantt.today')}
                    </div>
                  )}
                  <div className="h-9" aria-hidden="true" />
                </div>
              </div>

              {/* Project rows */}
              <div className="divide-y divide-border/70">
                {projects.map((project) => {
                  const bar = computePortfolioGanttBar(
                    project,
                    ganttWindow.windowStart,
                    ganttWindow.totalDays,
                  );
                  const classes = ganttBarClasses(project.healthStatus, bar?.isDerived ?? false);

                  return (
                    <div
                      key={project.id}
                      className="flex min-h-14 items-stretch hover:bg-muted/20"
                      data-testid={`gantt-row-${project.id}`}
                    >
                      {/* Left label cell */}
                      <div className="flex w-64 shrink-0 flex-col justify-center gap-0.5 border-r border-border px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          <Link
                            to="/o/$slug/projects/$id"
                            params={{ slug, id: project.id }}
                            className="truncate text-sm font-medium text-foreground hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            data-testid={`gantt-project-link-${project.id}`}
                          >
                            {project.name}
                          </Link>
                          {project.visibility === 'private' && (
                            <VisibilityIcon
                              shared={false}
                              className="size-3 shrink-0 text-muted-foreground"
                            />
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                          <span className="truncate">{project.ownerName ?? tp('unassigned')}</span>
                          <span>{project.completionPct}%</span>
                          {project.overdueTasks > 0 && (
                            <Badge variant="destructive" className="px-1.5 py-0 text-xs">
                              {tp('gantt.overdueShort', { count: String(project.overdueTasks) })}
                            </Badge>
                          )}
                        </div>
                      </div>

                      {/* Right timeline canvas */}
                      <div className="relative flex-1 py-2.5">
                        {/* Vertical bucket guide lines */}
                        {ganttWindow.buckets.map((bucket) => (
                          <div
                            key={bucket.key}
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 border-r border-border/40"
                            style={{ left: `${bucket.leftPct}%`, width: `${bucket.widthPct}%` }}
                          />
                        ))}

                        {/* Vertical Today marker */}
                        {ganttWindow.todayPct !== null && (
                          <div
                            aria-hidden="true"
                            className="pointer-events-none absolute inset-y-0 z-10 border-l-2 border-primary/80"
                            style={{ left: `${ganttWindow.todayPct}%` }}
                            data-testid={`gantt-today-line-${project.id}`}
                          />
                        )}

                        {/* Project span bar */}
                        {bar ? (
                          <Link
                            to="/o/$slug/projects/$id"
                            params={{ slug, id: project.id }}
                            aria-label={tp('gantt.barAria', {
                              name: project.name,
                              start: bar.startOn,
                              target: bar.targetOn,
                              pct: String(project.completionPct),
                            })}
                            className={cn(
                              'absolute top-1/2 flex h-11 -translate-y-1/2 items-center overflow-hidden rounded-md px-2 text-xs transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:h-7',
                              classes.shell,
                            )}
                            style={{ left: `${bar.leftPct}%`, width: `${bar.widthPct}%` }}
                            data-testid={`gantt-bar-${project.id}`}
                            data-derived={bar.isDerived ? 'true' : 'false'}
                          >
                            <span
                              aria-hidden="true"
                              className={cn('pointer-events-none absolute inset-y-0 left-0', classes.fill)}
                              style={{ width: `${project.completionPct}%` }}
                            />
                            <span className="relative z-10 truncate font-medium">
                              {project.name}
                            </span>
                          </Link>
                        ) : (
                          <div
                            className="flex h-full items-center px-3 text-xs text-muted-foreground"
                            data-testid={`gantt-unscheduled-${project.id}`}
                          >
                            <ProjectIcon name="calendar" className="mr-1.5 size-3.5" />
                            <span>{tp('unscheduled')}</span>
                          </div>
                        )}

                        {/* Milestone diamond markers */}
                        {project.milestones.map((ms) => {
                          const leftPct = computePortfolioMilestonePosition(
                            ms.dueOn,
                            ganttWindow.windowStart,
                            ganttWindow.totalDays,
                          );
                          if (leftPct === null || !ms.dueOn) return null;
                          const isDone = ms.status === 'completed';
                          const isOverdue = !isDone && ms.dueOn < asOfDate;
                          const diamondTone = isDone
                            ? 'border-success bg-success'
                            : isOverdue
                              ? 'border-destructive bg-destructive'
                              : 'border-primary bg-background';
                          const formattedDue = f.date(`${ms.dueOn}T00:00:00Z`);
                          const statusText = isDone
                            ? tp('gantt.milestoneCompleted')
                            : isOverdue
                              ? tp('gantt.milestoneOverdue')
                              : tp('gantt.milestoneOpen');

                          return (
                            <Tooltip key={ms.id}>
                              <TooltipTrigger
                                render={
                                  <button
                                    type="button"
                                    aria-label={tp('gantt.milestoneAria', {
                                      name: ms.name,
                                      due: formattedDue,
                                      status: statusText,
                                    })}
                                    className="absolute top-1/2 z-20 flex size-11 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-6"
                                    style={{ left: `${leftPct}%` }}
                                    data-testid={`gantt-milestone-${ms.id}`}
                                  />
                                }
                              >
                                <span
                                  aria-hidden="true"
                                  className={cn('block size-3 rotate-45 border-2', diamondTone)}
                                />
                              </TooltipTrigger>
                              <TooltipContent>
                                <div className="space-y-0.5 text-xs">
                                  <p className="font-medium">{ms.name}</p>
                                  <p className="tabular-nums text-muted-foreground">
                                    {formattedDue} · {statusText}
                                  </p>
                                </div>
                              </TooltipContent>
                            </Tooltip>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </Card>
        </>
      )}
    </div>
  );
}
