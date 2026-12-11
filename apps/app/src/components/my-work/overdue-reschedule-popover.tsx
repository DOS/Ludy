// SPDX-License-Identifier: AGPL-3.0-only
// Todoist-style Overdue quick Reschedule popover for the Quá hạn bucket header (Wave 16C Slice 1, #8046).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import type { Locale } from '../../i18n/locale.ts';
import { formatDayBucketShort, formatDayBucketWeekday } from '../../lib/my-work.ts';

export interface OverdueRescheduleMenuProps {
  today: string;
  tomorrow: string;
  thisWeekend: string;
  nextMonday: string;
  locale: Locale;
  pending: boolean;
  onRescheduleTo: (dueOn: string) => void;
  onPickDate: () => void;
}

export function OverdueRescheduleMenu({
  today,
  tomorrow,
  thisWeekend,
  nextMonday,
  locale,
  pending,
  onRescheduleTo,
  onPickDate,
}: OverdueRescheduleMenuProps) {
  const t = useTranslations('myWork');
  const dayHint = (day: string) => `${formatDayBucketWeekday(day, locale)} ${formatDayBucketShort(day, locale)}`;

  return (
    <div data-testid="overdue-reschedule-popover" className="space-y-1">
      <p className="px-2 py-1 text-xs font-semibold text-foreground">{t('reschedule.popoverTitle')}</p>
      <div className="flex flex-col gap-0.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="overdue-reschedule-today"
          onClick={() => onRescheduleTo(today)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.todayOption')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(today)}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="overdue-reschedule-tomorrow"
          onClick={() => onRescheduleTo(tomorrow)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.tomorrow')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(tomorrow)}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="overdue-reschedule-weekend"
          onClick={() => onRescheduleTo(thisWeekend)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.thisWeekend')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(thisWeekend)}</span>
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="overdue-reschedule-next-monday"
          onClick={() => onRescheduleTo(nextMonday)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.nextMondayOption')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(nextMonday)}</span>
        </Button>
        <div className="my-1 border-t border-border" />
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={pending}
          data-testid="overdue-reschedule-pick"
          onClick={onPickDate}
          className="h-8 w-full justify-start gap-1.5 px-2 text-xs font-normal max-md:min-h-11"
        >
          <ProjectIcon name="calendar" className="size-3.5 text-muted-foreground" />
          <span>{t('reschedule.pickDateOption')}</span>
        </Button>
      </div>
    </div>
  );
}

export interface OverdueReschedulePopoverProps extends OverdueRescheduleMenuProps {}

export function OverdueReschedulePopover({
  today,
  tomorrow,
  thisWeekend,
  nextMonday,
  locale,
  pending,
  onRescheduleTo,
  onPickDate,
}: OverdueReschedulePopoverProps) {
  const t = useTranslations('myWork');
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={pending}
            data-testid="overdue-reschedule-popover-trigger"
            aria-label={t('reschedule.popoverTitle')}
            className="gap-1 text-destructive hover:text-destructive max-md:min-h-11"
          />
        }
      >
        <ProjectIcon name="calendar" className="size-3.5" />
        <span>{t('reschedule.popoverTrigger')}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-60 p-2">
        <OverdueRescheduleMenu
          today={today}
          tomorrow={tomorrow}
          thisWeekend={thisWeekend}
          nextMonday={nextMonday}
          locale={locale}
          pending={pending}
          onRescheduleTo={(dueOn) => {
            setOpen(false);
            onRescheduleTo(dueOn);
          }}
          onPickDate={() => {
            setOpen(false);
            onPickDate();
          }}
        />
      </PopoverContent>
    </Popover>
  );
}
