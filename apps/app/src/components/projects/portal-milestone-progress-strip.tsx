// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal v2 Milestone Progress Overview Strip (#8703, Wave 19A Slice 3).
// Renders allowlisted milestone phase progress bars, target dates, status badges, and interactive filter chips
// using @ludy/ui primitives and design tokens only (WCAG 2.2 AA, >= 44px mobile touch targets, zero 360px overflow).
import { useTranslations } from 'use-intl';
import { vietnamToday, type ProjectPortalPublicMilestone } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { useFormat } from '../../i18n/provider.tsx';
import { isValidIsoCalendarDate } from '../../lib/project-portal.ts';

function milestoneStatusVariant(
  status: ProjectPortalPublicMilestone['status'],
): 'success' | 'secondary' | 'outline' {
  if (status === 'completed') return 'success';
  if (status === 'archived') return 'secondary';
  return 'outline';
}

export function PortalMilestoneProgressStrip({
  milestones,
  selectedMilestoneId,
  onSelectMilestone,
}: {
  milestones: readonly ProjectPortalPublicMilestone[];
  selectedMilestoneId: string | null;
  onSelectMilestone: (milestoneId: string | null) => void;
}) {
  const t = useTranslations('projects.portal.public');
  const f = useFormat();

  if (milestones.length === 0) return null;

  const formatTargetDate = (raw: string) =>
    isValidIsoCalendarDate(raw) ? f.date(raw) : f.date(vietnamToday(new Date(raw)));

  return (
    <section
      className="space-y-3"
      aria-label={t('milestonesSection')}
      data-testid="client-portal-milestones-section"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xs font-semibold text-muted-foreground">{t('milestonesSection')}</h2>
        <Badge variant="outline" className="tabular-nums">
          {milestones.length}
        </Badge>
      </div>

      <div
        role="group"
        aria-label={t('milestoneFilterLabel')}
        className="flex flex-wrap items-center gap-2"
        data-testid="portal-milestone-filter-chips"
      >
        <Button
          type="button"
          size="sm"
          variant={selectedMilestoneId === null ? 'default' : 'outline'}
          aria-pressed={selectedMilestoneId === null}
          className="min-h-11 max-w-full"
          data-testid="portal-milestone-chip-all"
          onClick={() => onSelectMilestone(null)}
        >
          <span className="truncate">{t('milestoneFilterAll')}</span>
        </Button>
        {milestones.map((ms) => {
          const active = selectedMilestoneId === ms.id;
          return (
            <Button
              key={ms.id}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className="min-h-11 max-w-full gap-1.5"
              data-testid={`portal-milestone-chip-${ms.id}`}
              onClick={() => onSelectMilestone(active ? null : ms.id)}
            >
              <span className="truncate">{ms.name}</span>
              <span className="shrink-0 text-xs tabular-nums">
                {`${ms.doneTasks}/${ms.totalTasks}`}
              </span>
            </Button>
          );
        })}
      </div>

      <div className="grid gap-3 sm:grid-cols-2" data-testid="portal-milestones-grid">
        {milestones.map((ms) => {
          const clampedPct = Math.min(100, Math.max(0, ms.progressPct));
          const isSelected = selectedMilestoneId === ms.id;
          return (
            <Card
              key={ms.id}
              className={isSelected ? 'border-primary' : undefined}
              data-testid={`portal-milestone-card-${ms.id}`}
            >
              <CardContent className="space-y-2.5 p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <h3 className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{ms.name}</h3>
                  <Badge variant={milestoneStatusVariant(ms.status)} data-testid={`portal-milestone-status-${ms.id}`}>
                    {t(`milestoneStatuses.${ms.status}`)}
                  </Badge>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
                  <span data-testid={`portal-milestone-counts-${ms.id}`}>
                    {t('milestoneTaskCounts', { done: ms.doneTasks, total: ms.totalTasks })}
                  </span>
                  <span className="font-medium text-foreground" data-testid={`portal-milestone-pct-${ms.id}`}>
                    {`${clampedPct}%`}
                  </span>
                </div>

                <div
                  role="progressbar"
                  aria-label={t('milestoneProgressBarAria', { name: ms.name, pct: clampedPct })}
                  aria-valuenow={clampedPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  data-testid={`portal-milestone-progress-${ms.id}`}
                >
                  <div
                    className={`h-full rounded-full transition-all ${clampedPct >= 100 ? 'bg-success' : 'bg-primary'}`}
                    style={{ width: `${clampedPct}%` }}
                  />
                </div>

                {ms.targetDate && (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid={`portal-milestone-target-${ms.id}`}
                  >
                    {t('milestoneTargetDate', { date: formatTargetDate(ms.targetDate) })}
                  </p>
                )}
              </CardContent>
            </Card>
          );
        })}
      </div>
    </section>
  );
}
