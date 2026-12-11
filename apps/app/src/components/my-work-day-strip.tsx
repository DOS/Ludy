// SPDX-License-Identifier: AGPL-3.0-only
// Horizontal Mon-Sun 7-day strip for My Work (Wave 14C Slice 2, #6950; Wave 16C Slice 1, #8046):
// Shows Todoist-style month header, < Today > week navigation, weekday, day number, and open item count badge.
import { useTranslations } from 'use-intl';
import { addTodoLocalDays } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../i18n/locale.ts';
import { formatDayBucketWeekday, formatWeekStripMonth, weekDaysStartingMonday } from '../lib/my-work.ts';

export interface MyWorkDayStripProps {
  today: string;
  weekAnchor: string;
  selectedDay: string | null;
  countsByDay: Readonly<Record<string, number>>;
  locale: Locale;
  onWeekAnchorChange: (nextAnchor: string) => void;
  onSelectDay: (day: string) => void;
  onTodayClick: () => void;
}

export function MyWorkDayStrip({
  today,
  weekAnchor,
  selectedDay,
  countsByDay,
  locale,
  onWeekAnchorChange,
  onSelectDay,
  onTodayClick,
}: MyWorkDayStripProps) {
  const t = useTranslations('myWork');
  const days = weekDaysStartingMonday(weekAnchor);
  const monthLabel = formatWeekStripMonth(weekAnchor, locale);

  return (
    <div
      data-testid="my-work-day-strip"
      className="space-y-1.5 rounded-lg border border-border bg-card px-2.5 py-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          data-testid="day-strip-month-label"
          className="text-xs font-semibold tracking-tight text-foreground"
        >
          {monthLabel}
        </span>
        <div className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/30 p-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('dayStrip.prevWeek')}
            data-testid="day-strip-prev-week"
            onClick={() => onWeekAnchorChange(addTodoLocalDays(weekAnchor, -7))}
            className="max-md:min-h-11 max-md:min-w-11"
          >
            <span aria-hidden="true">‹</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="day-strip-today"
            onClick={onTodayClick}
            className="px-2 text-xs font-medium max-md:min-h-11"
          >
            {t('dayStrip.today')}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t('dayStrip.nextWeek')}
            data-testid="day-strip-next-week"
            onClick={() => onWeekAnchorChange(addTodoLocalDays(weekAnchor, 7))}
            className="max-md:min-h-11 max-md:min-w-11"
          >
            <span aria-hidden="true">›</span>
          </Button>
        </div>
      </div>
      <div
        role="group"
        aria-label={t('dayStrip.label')}
        className="grid w-full min-w-0 grid-cols-7 gap-1 overflow-x-auto"
      >
        {days.map((day) => {
          const dayNum = Number(day.slice(8, 10));
          const weekday = formatDayBucketWeekday(day, locale);
          const count = countsByDay[day] ?? 0;
          const isToday = day === today;
          const isSelected = selectedDay === day;
          const isPast = day < today;
          return (
            <button
              key={day}
              type="button"
              data-testid={`day-strip-day-${day}`}
              aria-pressed={isSelected}
              aria-current={isToday ? 'date' : undefined}
              onClick={() => onSelectDay(day)}
              className={cn(
                'flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 rounded-md border px-1 py-1 text-center transition-colors motion-reduce:transition-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none md:min-h-11',
                isSelected
                  ? 'border-primary bg-primary/15 text-foreground'
                  : isToday
                    ? 'border-primary/50 bg-primary/5 text-foreground hover:bg-accent'
                    : isPast
                      ? 'border-transparent bg-muted/30 text-muted-foreground hover:bg-accent hover:text-foreground'
                      : 'border-transparent bg-transparent text-foreground hover:bg-accent',
              )}
            >
              <span className="truncate text-xs font-medium uppercase">{weekday}</span>
              <span className={cn('text-xs font-semibold tabular-nums', isToday && 'text-primary')}>
                {dayNum}
              </span>
              <span className="flex h-3.5 items-center justify-center">
                {count > 0 ? (
                  <span
                    data-testid={`day-strip-count-${day}`}
                    className={cn(
                      'inline-flex min-w-4 items-center justify-center rounded-full px-1 text-xs font-medium tabular-nums',
                      isSelected || isToday ? 'bg-primary text-primary-foreground' : 'bg-muted text-foreground',
                    )}
                  >
                    {count}
                  </span>
                ) : (
                  <span aria-hidden="true" className="size-1 rounded-full bg-transparent" />
                )}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
