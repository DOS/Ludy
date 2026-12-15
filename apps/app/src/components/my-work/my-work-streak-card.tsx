// SPDX-License-Identifier: AGPL-3.0-only
// Compact deterministic Weekly Productivity & Completion Streak card for My Work (Wave 17C Slice 2, #8350).
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { formatDayBucketShort, formatDayBucketWeekday } from '../../lib/my-work.ts';
import type { WeeklyStreakSummary } from '../../lib/my-work-smart-filters.ts';

export interface MyWorkStreakCardProps {
  readonly summary: WeeklyStreakSummary;
  readonly today: string;
  readonly locale: Locale;
  readonly embedded?: boolean | undefined;
}

export function MyWorkStreakCard({ summary, today, locale, embedded = false }: MyWorkStreakCardProps) {
  const t = useTranslations('myWork.streak');
  const maxDayCount = Math.max(1, ...summary.days.map((d) => d.count));

  return (
    <section
      aria-label={t('regionLabel')}
      data-testid="my-work-streak-card"
      className={cn(
        embedded
          ? 'flex flex-col gap-2.5'
          : 'flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-semibold text-foreground">{t('title')}</span>
        <Badge variant="secondary" data-testid="my-work-streak-weekly-count" className="text-xs tabular-nums">
          {t('doneCount', { count: String(summary.weeklyDoneCount) })}
        </Badge>
        <Badge
          variant={summary.currentStreakDays > 0 ? 'default' : 'outline'}
          data-testid="my-work-streak-days"
          className="text-xs tabular-nums"
        >
          {summary.currentStreakDays > 0
            ? t('streakDays', { days: String(summary.currentStreakDays) })
            : t('streakZero')}
        </Badge>
        <span className="text-xs text-muted-foreground tabular-nums" data-testid="my-work-streak-today">
          {t('todayDone', { count: String(summary.todayDoneCount) })}
        </span>
      </div>
      <div className="flex items-end gap-1.5" role="list" aria-label={t('title')}>
        {summary.days.map((point) => {
          const isToday = point.date === today;
          const heightPct = point.count === 0 ? 18 : Math.max(32, Math.round((point.count / maxDayCount) * 100));
          const rawWeekday = formatDayBucketWeekday(point.date, locale);
          const shortWeekday = locale === 'vi' ? rawWeekday.replace(/^Th\s+/, 'T') : rawWeekday.slice(0, 2);
          const dayShort = `${rawWeekday} ${formatDayBucketShort(point.date, locale)}`;
          return (
            <Tooltip key={point.date}>
              <TooltipTrigger
                render={
                  <div
                    role="listitem"
                    tabIndex={0}
                    aria-label={t('dayTooltip', { day: dayShort, count: String(point.count) })}
                    data-testid={`my-work-streak-day-${point.date}`}
                    className="flex flex-col items-center gap-1 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  />
                }
              >
                <div className="flex h-6 w-3 items-end rounded-sm bg-muted/60 p-0.5">
                  <div
                    className={cn(
                      'w-full rounded-xs transition-all',
                      point.count > 0 ? 'bg-primary' : 'bg-muted-foreground/25',
                    )}
                    style={{ height: `${String(heightPct)}%` }}
                  />
                </div>
                <span
                  className={cn(
                    'text-xs leading-none tabular-nums',
                    isToday ? 'font-semibold text-foreground' : 'text-muted-foreground',
                  )}
                >
                  {shortWeekday}
                </span>
              </TooltipTrigger>
              <TooltipContent>{t('dayTooltip', { day: dayShort, count: String(point.count) })}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </section>
  );
}
