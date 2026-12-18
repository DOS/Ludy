// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Cross-Project Team Capacity Heatmap matrix, lazy-mounted cell drill-down drawer,
// draggable task pills, and mobile heat-strip cards (Wave 29C Slice 2, #9778, Epic #9776).
import {
  PROJECT_WORKLOAD_HEAT_BANDS,
  type ProjectWorkloadCell,
  type ProjectWorkloadMemberRow,
  type ProjectWorkloadSummary,
  type ProjectWorkloadTaskItem,
  type ProjectWorkloadWeekBucket,
} from '@ludy/kernel-contract';
import { useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { memberLabel } from '../project-task-dialog.tsx';
import {
  formatShortDayMonth,
  formatWorkloadDays,
  formatWorkloadHours,
  heatmapCellTone,
  summarizeWeekHolidays,
  workloadUsagePct,
} from '../../lib/projects-workload.ts';
import { taskTitleHidden, taskTitleText } from '../../lib/task-title.ts';

export const WORKLOAD_DRAG_MIME = 'application/x-ludy-workload-task';

// Opaque neutral badge surface over tinted heatmap/summary containers so every badge exceeds 4.5:1 WCAG 2.2 AA
// contrast in both light and dark modes (overriding Badge's dark translucent surface).
const HEATMAP_BADGE_SURFACE = 'bg-card dark:bg-card';

export function WorkloadTaskPill({
  task,
  onSelect,
  compact = false,
  canDrag = false,
  onDragStartTask,
  onDragEndTask,
}: {
  task: ProjectWorkloadTaskItem;
  onSelect: (task: ProjectWorkloadTaskItem) => void;
  compact?: boolean | undefined;
  canDrag?: boolean | undefined;
  onDragStartTask?: ((task: ProjectWorkloadTaskItem) => void) | undefined;
  onDragEndTask?: (() => void) | undefined;
}) {
  const t = useTranslations('projects');
  const title = taskTitleText(task);
  const hidden = taskTitleHidden(task);
  const draggable = canDrag && !task.checkedOut;

  const handleDragStart = (e: DragEvent<HTMLButtonElement>) => {
    if (!draggable) {
      e.preventDefault();
      return;
    }
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData(WORKLOAD_DRAG_MIME, task.id);
      e.dataTransfer.setData('text/plain', task.id);
    }
    onDragStartTask?.(task);
  };

  return (
    <button
      type="button"
      draggable={draggable || undefined}
      onDragStart={draggable ? handleDragStart : undefined}
      onDragEnd={draggable ? onDragEndTask : undefined}
      onClick={() => onSelect(task)}
      data-testid={`workload-task-pill-${task.id}`}
      data-draggable={draggable ? 'true' : 'false'}
      className={cn(
        'flex min-h-11 w-full flex-col items-start justify-center gap-1 rounded-lg border bg-background px-2.5 py-2 text-left text-xs transition-colors hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
        draggable && 'cursor-grab active:cursor-grabbing',
        task.isOverdue || task.onLeaveConflict
          ? 'border-destructive/50'
          : task.isBlocked || task.onHolidayConflict
            ? 'border-warning/50'
            : 'border-border',
      )}
    >
      <span className="sr-only">{t('workload.rebalanceButtonPrefix')} </span>
      <div className="flex w-full items-start justify-between gap-1.5">
        <span className="flex min-w-0 items-start gap-1">
          {draggable && <ProjectIcon name="grip" className="mt-0.5 size-3.5 text-muted-foreground" />}
          <span className="line-clamp-2 font-medium text-foreground">
            {title}
            {hidden && (
              <span className="ml-1 text-xs font-normal text-warning">
                ({hidden})
              </span>
            )}
          </span>
        </span>
        {task.estimatedMinutes !== null && (
          <Badge variant="secondary" className="shrink-0 tabular-nums">
            {t('workload.estimateTag', { hours: formatWorkloadHours(task.estimatedMinutes) })}
          </Badge>
        )}
      </div>
      {!compact && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
          <span className="truncate">{task.projectName}</span>
          {task.dueDate && <span>· {formatShortDayMonth(task.dueDate)}</span>}
          {task.isOverdue && (
            <Badge variant="destructive" className="h-4 px-1 text-xs">
              {t('workload.overdueTag')}
            </Badge>
          )}
          {task.onLeaveConflict && (
            <Badge
              variant="destructive"
              className="h-4 px-1 text-xs"
              data-testid={`workload-task-leave-conflict-${task.id}`}
            >
              {t('workload.onLeaveConflictTag')}
            </Badge>
          )}
          {task.onHolidayConflict && (
            <Badge
              variant="warning"
              className="h-4 px-1 text-xs"
              data-testid={`workload-task-holiday-conflict-${task.id}`}
            >
              {t('workload.onHolidayConflictTag')}
            </Badge>
          )}
          {task.isBlocked && (
            <Badge variant="warning" className="h-4 px-1 text-xs">
              {t('workload.blockedTag')}
            </Badge>
          )}
          {task.checkedOut && (
            <Badge variant="warning" className="h-4 px-1 text-xs">
              {t('timeline.checkedOutTag')}
            </Badge>
          )}
        </div>
      )}
    </button>
  );
}

export interface WorkloadCellDrillDownDrawerProps {
  open: boolean;
  member: ProjectWorkloadMemberRow | null;
  cell: ProjectWorkloadCell | null;
  week: ProjectWorkloadWeekBucket | null;
  canWriteTasks: boolean;
  onClose: () => void;
  onSelectTask: (task: ProjectWorkloadTaskItem) => void;
  onDragStartTask?: ((task: ProjectWorkloadTaskItem) => void) | undefined;
  onDragEndTask?: (() => void) | undefined;
}

function WorkloadCellDrillDownDrawerContent({
  member,
  cell,
  week,
  canWriteTasks,
  onClose,
  onSelectTask,
  onDragStartTask,
  onDragEndTask,
}: {
  member: ProjectWorkloadMemberRow;
  cell: ProjectWorkloadCell;
  week: ProjectWorkloadWeekBucket;
  canWriteTasks: boolean;
  onClose: () => void;
  onSelectTask: (task: ProjectWorkloadTaskItem) => void;
  onDragStartTask?: ((task: ProjectWorkloadTaskItem) => void) | undefined;
  onDragEndTask?: (() => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const name = memberLabel(member);
  const tone = heatmapCellTone(cell.heatBand);
  const barPct = workloadUsagePct(cell.estimatedMinutes, cell.effectiveWeeklyMinutes);
  const breakdownTotalMinutes = cell.projectBreakdown.reduce((acc, item) => acc + item.estimatedMinutes, 0);
  const breakdownDenominator = Math.max(breakdownTotalMinutes, cell.effectiveWeeklyMinutes, 1);
  const drawerTitle = t('workload.drillDownTitle', { name });

  return (
    <Card
      padding="md"
      role="region"
      aria-label={drawerTitle}
      className="space-y-4 border-primary/40"
      data-testid="workload-heatmap-drilldown-drawer"
    >
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
        <div className="min-w-0 space-y-0.5">
          <h3 className="text-base font-semibold text-foreground">{drawerTitle}</h3>
          <p className="text-xs text-muted-foreground tabular-nums">
            {t('workload.drillDownSubtitle', {
              week: String(week.isoWeek),
              start: formatShortDayMonth(week.weekStart),
              end: formatShortDayMonth(week.weekEnd),
            })}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0"
          aria-label={tc('close')}
          onClick={onClose}
          data-testid="workload-drilldown-close"
        >
          <ProjectIcon name="remove" />
          {tc('close')}
        </Button>
      </div>

      <div
        className={cn('space-y-2.5 rounded-lg border p-3', tone.surfaceClass, tone.borderClass)}
        data-testid="workload-drilldown-capacity-summary"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-foreground">{t('workload.drillDownCapacityTitle')}</h4>
          <Badge variant={tone.badgeVariant} className={cn(HEATMAP_BADGE_SURFACE, 'tabular-nums')}>
            {t(`workload.heatBand.${cell.heatBand}` as never)} · {String(cell.utilizationPct)}%
          </Badge>
        </div>

        <p className="text-xs font-medium text-foreground tabular-nums">
          {t('workload.drillDownHoursSummary', {
            estimated: formatWorkloadHours(cell.estimatedMinutes),
            effective: formatWorkloadHours(cell.effectiveWeeklyMinutes),
            base: formatWorkloadHours(member.capacity.weeklyMinutes),
          })}
        </p>

        <div className="h-2 w-full overflow-hidden rounded-full bg-background/80" aria-hidden="true">
          <div
            className={cn(
              'h-full rounded-full transition-all',
              cell.overloaded ? 'bg-destructive' : cell.heatBand === 'near_limit' ? 'bg-warning' : 'bg-primary',
            )}
            style={{ width: `${barPct}%` }}
          />
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs text-foreground tabular-nums">
          {cell.leaveDays > 0 && (
            <Badge variant="warning" className={cn(HEATMAP_BADGE_SURFACE, 'tabular-nums')}>
              {t('workload.leaveDaysPill', { days: formatWorkloadDays(cell.leaveDays) })}
            </Badge>
          )}
          {cell.holidayDays > 0 && (
            <Badge variant="secondary" className={cn(HEATMAP_BADGE_SURFACE, 'tabular-nums')}>
              {t('workload.holidayDaysPill', { days: String(cell.holidayDays) })}
            </Badge>
          )}
          <span>
            {t('workload.statusBreakdown', {
              todo: String(cell.todoTasks),
              inProgress: String(cell.inProgressTasks),
              blocked: String(cell.blockedTasks),
            })}
          </span>
        </div>

        {cell.leaveDates.length > 0 && (
          <p className="text-xs text-foreground tabular-nums" data-testid="workload-drilldown-leave-dates">
            {t('workload.drillDownLeaveDates', {
              dates: cell.leaveDates.map(formatShortDayMonth).join(', '),
            })}
          </p>
        )}
        {cell.holidayDates.length > 0 && (
          <p className="text-xs text-foreground tabular-nums" data-testid="workload-drilldown-holiday-dates">
            {t('workload.drillDownHolidayDates', {
              dates: cell.holidayDates.map(formatShortDayMonth).join(', '),
            })}
          </p>
        )}
      </div>

      {cell.hasLeaveConflict && (
        <Alert className="border-destructive/40 bg-destructive/10">
          <AlertDescription>{t('workload.rebalanceLeaveConflictNotice')}</AlertDescription>
        </Alert>
      )}
      {cell.hasHolidayConflict && (
        <Alert className="border-warning/40 bg-warning/10">
          <AlertDescription>{t('workload.rebalanceHolidayConflictNotice')}</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-2.5" aria-label={t('workload.drillDownProjectsTitle')}>
          <h4 className="text-sm font-semibold text-foreground">{t('workload.drillDownProjectsTitle')}</h4>
          {cell.projectBreakdown.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('workload.drillDownProjectsEmpty')}</p>
          ) : (
            <ul className="space-y-2" data-testid="workload-drilldown-project-list">
              {cell.projectBreakdown.map((item) => {
                const widthPct = Math.min(100, Math.round((item.estimatedMinutes / breakdownDenominator) * 100));
                return (
                  <li
                    key={item.projectId}
                    className="space-y-1 rounded-lg border bg-background p-2.5 text-xs"
                    data-testid={`workload-drilldown-project-${item.projectId}`}
                  >
                    <div className="flex items-center justify-between gap-2 tabular-nums">
                      <span className="truncate font-medium text-foreground">{item.projectName}</span>
                      <span className="shrink-0 text-muted-foreground">
                        {formatWorkloadHours(item.estimatedMinutes)}h · {t('workload.heatmapTaskCount', { count: String(item.openTasks) })}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                      <div className="h-full rounded-full bg-primary" style={{ width: `${widthPct}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section
          className="space-y-2.5"
          aria-label={t('workload.drillDownTasksTitle', { count: String(cell.tasks.length) })}
        >
          <div className="space-y-0.5">
            <h4 className="text-sm font-semibold text-foreground">
              {t('workload.drillDownTasksTitle', { count: String(cell.tasks.length) })}
            </h4>
            {canWriteTasks ? (
              <p className="text-xs text-muted-foreground">{t('workload.drillDownDragHint')}</p>
            ) : (
              <p className="text-xs text-muted-foreground">{t('workload.rebalanceReadOnlyNotice')}</p>
            )}
          </div>
          {cell.tasks.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('workload.drillDownTasksEmpty')}</p>
          ) : (
            <div className="space-y-2" data-testid="workload-drilldown-task-list">
              {cell.tasks.map((task) => (
                <WorkloadTaskPill
                  key={task.id}
                  task={task}
                  canDrag={canWriteTasks}
                  onSelect={onSelectTask}
                  onDragStartTask={onDragStartTask}
                  onDragEndTask={onDragEndTask}
                />
              ))}
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}

/** Lazy-mounted Cell Drill-Down Drawer (#9293): returns null with zero child hooks when closed. */
export function WorkloadCellDrillDownDrawer(props: WorkloadCellDrillDownDrawerProps) {
  if (!props.open || !props.member || !props.cell || !props.week) {
    return null;
  }
  return (
    <WorkloadCellDrillDownDrawerContent
      member={props.member}
      cell={props.cell}
      week={props.week}
      canWriteTasks={props.canWriteTasks}
      onClose={props.onClose}
      onSelectTask={props.onSelectTask}
      onDragStartTask={props.onDragStartTask}
      onDragEndTask={props.onDragEndTask}
    />
  );
}

export interface ProjectWorkloadHeatmapProps {
  summary: ProjectWorkloadSummary;
  members: readonly ProjectWorkloadMemberRow[];
  canWriteTasks: boolean;
  draggingTaskId: string | null;
  selectedCellKey: string | null;
  onSelectCell: (
    member: ProjectWorkloadMemberRow,
    cell: ProjectWorkloadCell,
    week: ProjectWorkloadWeekBucket,
  ) => void;
  onEditCapacity: (member: ProjectWorkloadMemberRow) => void;
  onSelectTask: (task: ProjectWorkloadTaskItem) => void;
  onDragStartTask: (task: ProjectWorkloadTaskItem) => void;
  onDragEndTask: () => void;
  onDropTaskOnCell: (
    taskId: string,
    member: ProjectWorkloadMemberRow,
    cell: ProjectWorkloadCell,
    week: ProjectWorkloadWeekBucket,
  ) => void;
}

function readDroppedTaskId(e: DragEvent<HTMLElement>, fallbackId: string | null): string {
  return (
    e.dataTransfer?.getData(WORKLOAD_DRAG_MIME) ||
    e.dataTransfer?.getData('text/plain') ||
    fallbackId ||
    ''
  );
}

export function ProjectWorkloadHeatmap({
  summary,
  members,
  canWriteTasks,
  draggingTaskId,
  selectedCellKey,
  onSelectCell,
  onEditCapacity,
  onSelectTask,
  onDragStartTask,
  onDragEndTask,
  onDropTaskOnCell,
}: ProjectWorkloadHeatmapProps) {
  const t = useTranslations('projects');
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const overdueHint = t('workload.colOverdueHint');

  const handleCellDragOver = (e: DragEvent<HTMLElement>, cellKey: string) => {
    if (!canWriteTasks) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'move';
    }
    setDragOverKey((prev) => (prev === cellKey ? prev : cellKey));
  };

  const handleCellDragLeave = (e: DragEvent<HTMLElement>, cellKey: string) => {
    const next = e.relatedTarget as Node | null;
    if (next && typeof e.currentTarget.contains === 'function' && e.currentTarget.contains(next)) {
      return;
    }
    setDragOverKey((prev) => (prev === cellKey ? null : prev));
  };

  const handleCellDrop = (
    e: DragEvent<HTMLElement>,
    member: ProjectWorkloadMemberRow,
    cell: ProjectWorkloadCell,
    week: ProjectWorkloadWeekBucket,
  ) => {
    e.preventDefault();
    setDragOverKey(null);
    if (!canWriteTasks) return;
    const droppedId = readDroppedTaskId(e, draggingTaskId);
    if (!droppedId) return;
    onDropTaskOnCell(droppedId, member, cell, week);
  };

  return (
    <div className="space-y-3" data-testid="workload-heatmap-container">
      <div
        className="flex flex-wrap items-center gap-2 text-xs text-foreground"
        aria-label={t('workload.heatmapLegendLabel')}
        data-testid="workload-heatmap-legend"
      >
        <span className="font-medium text-muted-foreground">{t('workload.heatmapLegendLabel')}:</span>
        {PROJECT_WORKLOAD_HEAT_BANDS.map((band) => {
          const tone = heatmapCellTone(band);
          return (
            <span
              key={band}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs font-medium text-foreground',
                tone.surfaceClass,
                tone.borderClass,
              )}
              data-testid={`workload-heatmap-legend-${band}`}
            >
              {t(`workload.heatBand.${band}` as never)}
            </span>
          );
        })}
      </div>

      <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
        <Table aria-label={t('workload.heatmapGridLabel')} data-testid="workload-heatmap-grid">
          <TableHeader>
            <TableRow>
              <TableHead className="min-w-52">{t('workload.colMember')}</TableHead>
              <TableHead
                className="w-36"
                aria-label={`${t('workload.colOverdue')}. ${overdueHint}`}
              >
                {t('workload.colOverdue')}
              </TableHead>
              {summary.window.weeks.map((week) => {
                const weekHolidays = summarizeWeekHolidays(summary.window.holidays, week.weekStart, week.weekEnd);
                return (
                  <TableHead key={week.weekStart} className="min-w-40 align-top tabular-nums">
                    <div>{t('workload.weekLabel', { week: String(week.isoWeek) })}</div>
                    <div className="text-xs font-normal text-muted-foreground">
                      {t('workload.weekRange', {
                        start: formatShortDayMonth(week.weekStart),
                        end: formatShortDayMonth(week.weekEnd),
                      })}
                    </div>
                    {weekHolidays.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {weekHolidays.map((h) => (
                          <Badge
                            key={h.key}
                            variant={h.kind === 'holiday' ? 'warning' : 'secondary'}
                            className="max-w-full whitespace-normal text-left text-xs font-normal"
                            data-testid={`workload-week-holiday-${h.dates[0]}`}
                          >
                            {h.kind === 'holiday'
                              ? t('workload.weekHolidayBadge', { date: h.dateRangeLabel, name: h.name })
                              : t('workload.weekCompensatoryBadge', { date: h.dateRangeLabel, name: h.name })}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </TableHead>
                );
              })}
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((member) => {
              const name = memberLabel(member);
              const capHours = formatWorkloadHours(member.capacity.weeklyMinutes);
              const capLabel =
                member.capacity.maxActiveTasks === null
                  ? t('workload.capacityNoTaskCapHint', { hours: capHours })
                  : member.capacity.hasOverride
                    ? t('workload.capacityCustomHint', {
                        hours: capHours,
                        tasks: String(member.capacity.maxActiveTasks),
                      })
                    : t('workload.capacityDefaultHint', {
                        hours: capHours,
                        tasks: String(member.capacity.maxActiveTasks),
                      });

              return (
                <TableRow key={member.userId} data-testid={`workload-member-row-${member.userId}`}>
                  <TableCell className="align-top">
                    <div className="space-y-1.5">
                      <div className="font-medium text-foreground">{name}</div>
                      {member.positionTitles.length > 0 && (
                        <p className="text-xs text-muted-foreground">{member.positionTitles.join(', ')}</p>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                        <span>{capLabel}</span>
                        {member.unscheduledCount > 0 && (
                          <Badge variant="outline">
                            {t('workload.unscheduledCountChip', { count: String(member.unscheduledCount) })}
                          </Badge>
                        )}
                      </div>
                      {member.capacity.canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          aria-label={t('workload.editCapacityOf', { name })}
                          onClick={() => onEditCapacity(member)}
                          data-testid={`workload-edit-capacity-${member.userId}`}
                        >
                          <ProjectIcon name="edit" />
                          {t('workload.editCapacity')}
                        </Button>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="align-top">
                    {member.overdue.openTasks === 0 ? (
                      <span className="text-xs text-muted-foreground tabular-nums">0</span>
                    ) : (
                      <div className="space-y-1.5">
                        <Badge
                          variant="destructive"
                          className="tabular-nums"
                          aria-label={`${t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}. ${overdueHint}`}
                        >
                          {t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}
                        </Badge>
                        {member.overdue.tasks.map((task) => (
                          <WorkloadTaskPill
                            key={task.id}
                            task={task}
                            compact
                            canDrag={canWriteTasks}
                            onSelect={onSelectTask}
                            onDragStartTask={onDragStartTask}
                            onDragEndTask={onDragEndTask}
                          />
                        ))}
                      </div>
                    )}
                  </TableCell>
                  {member.weeks.map((cell, idx) => {
                    const week = summary.window.weeks[idx];
                    if (!week) return null;
                    const cellKey = `${member.userId}::${cell.weekStart}`;
                    const tone = heatmapCellTone(cell.heatBand);
                    const isDragOver = dragOverKey === cellKey;
                    const isSelected = selectedCellKey === cellKey;
                    const estHours = formatWorkloadHours(cell.estimatedMinutes);
                    const effHours = formatWorkloadHours(cell.effectiveWeeklyMinutes);

                    return (
                      <TableCell
                        key={cell.weekStart}
                        className="align-top p-2"
                        onDragOver={(e) => handleCellDragOver(e, cellKey)}
                        onDragLeave={(e) => handleCellDragLeave(e, cellKey)}
                        onDrop={(e) => handleCellDrop(e, member, cell, week)}
                        data-testid={`workload-heatmap-dropzone-${member.userId}-${cell.weekStart}`}
                      >
                        <button
                          type="button"
                          onClick={() => onSelectCell(member, cell, week)}
                          aria-pressed={isSelected}
                          aria-label={t('workload.heatmapCellAriaLabel', {
                            name,
                            week: String(week.isoWeek),
                            pct: String(cell.utilizationPct),
                            estimated: estHours,
                            effective: effHours,
                            tasks: String(cell.openTasks),
                          })}
                          data-testid={`workload-heatmap-cell-${member.userId}-${cell.weekStart}`}
                          data-heat-band={cell.heatBand}
                          className={cn(
                            'flex min-h-11 w-full flex-col items-start gap-1.5 rounded-lg border p-2.5 text-left text-xs text-foreground transition-colors hover:brightness-95 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                            tone.surfaceClass,
                            tone.borderClass,
                            isSelected && 'ring-2 ring-ring',
                            isDragOver && 'ring-2 ring-primary',
                          )}
                        >
                          <div className="flex w-full items-center justify-between gap-1.5 tabular-nums">
                            <span className="text-sm font-semibold text-foreground">
                              {String(cell.utilizationPct)}%
                            </span>
                            {cell.overloaded ? (
                              <Badge
                                variant="destructive"
                                className={HEATMAP_BADGE_SURFACE}
                                data-testid={`workload-overloaded-badge-${member.userId}-${cell.weekStart}`}
                              >
                                {t('workload.overloadedBadge')}
                              </Badge>
                            ) : (
                              <Badge variant={tone.badgeVariant} className={HEATMAP_BADGE_SURFACE}>
                                {t(`workload.heatBand.${cell.heatBand}` as never)}
                              </Badge>
                            )}
                          </div>

                          <div className="flex w-full flex-wrap items-center justify-between gap-1 text-xs text-foreground tabular-nums">
                            <span className="font-medium">
                              {estHours}h / {effHours}h
                            </span>
                            <Badge
                              variant="outline"
                              className={cn(HEATMAP_BADGE_SURFACE, 'text-foreground tabular-nums')}
                            >
                              {t('workload.heatmapTaskCount', { count: String(cell.openTasks) })}
                            </Badge>
                          </div>

                          {(cell.leaveDays > 0 ||
                            cell.holidayDays > 0 ||
                            cell.hasLeaveConflict ||
                            cell.hasHolidayConflict) && (
                            <div className="flex flex-wrap items-center gap-1 tabular-nums">
                              {cell.leaveDays > 0 && (
                                <Badge
                                  variant="warning"
                                  className={HEATMAP_BADGE_SURFACE}
                                  data-testid={`workload-leave-pill-${member.userId}-${cell.weekStart}`}
                                >
                                  {t('workload.leaveDaysPill', { days: formatWorkloadDays(cell.leaveDays) })}
                                </Badge>
                              )}
                              {cell.holidayDays > 0 && (
                                <Badge
                                  variant="secondary"
                                  className={HEATMAP_BADGE_SURFACE}
                                  data-testid={`workload-holiday-pill-${member.userId}-${cell.weekStart}`}
                                >
                                  {t('workload.holidayDaysPill', { days: String(cell.holidayDays) })}
                                </Badge>
                              )}
                              {cell.hasLeaveConflict && (
                                <Badge
                                  variant="destructive"
                                  className={HEATMAP_BADGE_SURFACE}
                                  data-testid={`workload-cell-leave-conflict-${member.userId}-${cell.weekStart}`}
                                >
                                  {t('workload.onLeaveConflictTag')}
                                </Badge>
                              )}
                              {cell.hasHolidayConflict && (
                                <Badge
                                  variant="warning"
                                  className={HEATMAP_BADGE_SURFACE}
                                  data-testid={`workload-cell-holiday-conflict-${member.userId}-${cell.weekStart}`}
                                >
                                  {t('workload.onHolidayConflictTag')}
                                </Badge>
                              )}
                            </div>
                          )}

                          {isDragOver && (
                            <span className="text-xs font-medium text-primary">{t('workload.dropCellHint')}</span>
                          )}
                        </button>
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>

      <div className="space-y-3 md:hidden" data-testid="workload-mobile-cards">
        {members.map((member) => {
          const name = memberLabel(member);
          const capHours = formatWorkloadHours(member.capacity.weeklyMinutes);
          const capLabel =
            member.capacity.maxActiveTasks === null
              ? t('workload.capacityNoTaskCapHint', { hours: capHours })
              : member.capacity.hasOverride
                ? t('workload.capacityCustomHint', {
                    hours: capHours,
                    tasks: String(member.capacity.maxActiveTasks),
                  })
                : t('workload.capacityDefaultHint', {
                    hours: capHours,
                    tasks: String(member.capacity.maxActiveTasks),
                  });

          return (
            <Card key={member.userId} padding="md" className="space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h3 className="truncate font-semibold text-foreground">{name}</h3>
                  {member.positionTitles.length > 0 && (
                    <p className="text-xs text-muted-foreground">{member.positionTitles.join(', ')}</p>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                    <span>{capLabel}</span>
                    {member.unscheduledCount > 0 && (
                      <Badge variant="outline">
                        {t('workload.unscheduledCountChip', { count: String(member.unscheduledCount) })}
                      </Badge>
                    )}
                  </div>
                </div>
                {member.capacity.canEdit && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    aria-label={t('workload.editCapacityOf', { name })}
                    onClick={() => onEditCapacity(member)}
                  >
                    {t('workload.editCapacity')}
                  </Button>
                )}
              </div>

              {member.overdue.openTasks > 0 && (
                <div className="space-y-1.5">
                  <Badge
                    variant="destructive"
                    className="tabular-nums"
                    aria-label={`${t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}. ${overdueHint}`}
                  >
                    {t('workload.overdueCountChip', { count: String(member.overdue.openTasks) })}
                  </Badge>
                  {member.overdue.tasks.map((task) => (
                    <WorkloadTaskPill
                      key={task.id}
                      task={task}
                      canDrag={canWriteTasks}
                      onSelect={onSelectTask}
                      onDragStartTask={onDragStartTask}
                      onDragEndTask={onDragEndTask}
                    />
                  ))}
                </div>
              )}

              <div className="grid grid-cols-2 gap-2">
                {member.weeks.map((cell, idx) => {
                  const week = summary.window.weeks[idx];
                  if (!week) return null;
                  const cellKey = `${member.userId}::${cell.weekStart}`;
                  const tone = heatmapCellTone(cell.heatBand);
                  const isSelected = selectedCellKey === cellKey;
                  const estHours = formatWorkloadHours(cell.estimatedMinutes);
                  const effHours = formatWorkloadHours(cell.effectiveWeeklyMinutes);

                  return (
                    <button
                      key={cell.weekStart}
                      type="button"
                      onClick={() => onSelectCell(member, cell, week)}
                      aria-pressed={isSelected}
                      aria-label={t('workload.heatmapCellAriaLabel', {
                        name,
                        week: String(week.isoWeek),
                        pct: String(cell.utilizationPct),
                        estimated: estHours,
                        effective: effHours,
                        tasks: String(cell.openTasks),
                      })}
                      data-testid={`workload-heatmap-mobile-cell-${member.userId}-${cell.weekStart}`}
                      data-heat-band={cell.heatBand}
                      className={cn(
                        'flex min-h-11 min-w-0 w-full flex-col items-start gap-1 rounded-lg border p-2.5 text-left text-xs text-foreground transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                        tone.surfaceClass,
                        tone.borderClass,
                        isSelected && 'ring-2 ring-ring',
                      )}
                    >
                      <div className="flex w-full items-center justify-between gap-1 tabular-nums">
                        <span className="font-medium text-foreground">
                          {t('workload.weekLabel', { week: String(week.isoWeek) })}
                        </span>
                        <span className="font-semibold text-foreground">{String(cell.utilizationPct)}%</span>
                      </div>
                      <div className="flex w-full flex-wrap items-center justify-between gap-1 tabular-nums">
                        <span>
                          {estHours}h / {effHours}h
                        </span>
                        <span>{t('workload.heatmapTaskCount', { count: String(cell.openTasks) })}</span>
                      </div>
                      {(cell.overloaded || cell.leaveDays > 0 || cell.hasLeaveConflict || cell.hasHolidayConflict) && (
                        <div className="flex max-w-full flex-wrap gap-1 tabular-nums">
                          {cell.overloaded && (
                            <Badge
                              variant="destructive"
                              className={cn(HEATMAP_BADGE_SURFACE, 'max-w-full whitespace-normal text-left')}
                            >
                              {t('workload.overloadedBadge')}
                            </Badge>
                          )}
                          {cell.leaveDays > 0 && (
                            <Badge
                              variant="warning"
                              className={cn(HEATMAP_BADGE_SURFACE, 'max-w-full whitespace-normal text-left')}
                            >
                              {t('workload.leaveDaysPill', { days: formatWorkloadDays(cell.leaveDays) })}
                            </Badge>
                          )}
                          {cell.hasLeaveConflict && (
                            <Badge
                              variant="destructive"
                              className={cn(HEATMAP_BADGE_SURFACE, 'max-w-full whitespace-normal text-left')}
                            >
                              {t('workload.onLeaveConflictTag')}
                            </Badge>
                          )}
                          {cell.hasHolidayConflict && (
                            <Badge
                              variant="warning"
                              className={cn(HEATMAP_BADGE_SURFACE, 'max-w-full whitespace-normal text-left')}
                            >
                              {t('workload.onHolidayConflictTag')}
                            </Badge>
                          )}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
