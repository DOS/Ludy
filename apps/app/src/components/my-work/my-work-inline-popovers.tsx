// SPDX-License-Identifier: AGPL-3.0-only
// Inline 1-click Priority and Due Date quick-edit popovers for /$slug/my-work rows (Wave 16C Slice 3, #8048).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { TODO_PRIORITIES, type TodoPriority } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { formatDayBucketShort, formatDayBucketWeekday } from '../../lib/my-work.ts';
import { DateInput } from '../date-input.tsx';

const PRIORITY_BADGE_VARIANT: Record<TodoPriority, 'destructive' | 'warning' | 'brand' | 'outline'> = {
  1: 'destructive',
  2: 'warning',
  3: 'brand',
  4: 'outline',
};

const PRIORITY_ICON_COLOR: Record<TodoPriority, string> = {
  1: 'text-destructive',
  2: 'text-warning',
  3: 'text-primary',
  4: 'text-muted-foreground',
};

function PriorityFlagIcon({ className }: { className?: string | undefined }) {
  return (
    <svg
      viewBox="0 0 12 12"
      className={cn('size-3 shrink-0', className)}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      aria-hidden="true"
    >
      <path d="M2.5 1.5v9M2.5 2h6.5l-1.5 2.5L9 7H2.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export interface MyWorkInlinePriorityMenuProps {
  currentPriority: TodoPriority;
  pending: boolean;
  onSelectPriority: (priority: TodoPriority) => void;
}

/** Pure priority option list exported for SSR unit tests and Popover content. */
export function MyWorkInlinePriorityMenu({
  currentPriority,
  pending,
  onSelectPriority,
}: MyWorkInlinePriorityMenuProps) {
  const t = useTranslations('myWork');

  return (
    <div data-testid="todo-inline-priority-popover" className="space-y-1">
      <p className="px-2 py-1 text-xs font-semibold text-foreground">{t('inlinePriority.title')}</p>
      <div className="flex flex-col gap-0.5">
        {TODO_PRIORITIES.map((p) => {
          const active = currentPriority === p;
          return (
            <Button
              key={p}
              type="button"
              variant={active ? 'secondary' : 'ghost'}
              size="sm"
              disabled={pending}
              aria-pressed={active}
              data-testid={`todo-inline-priority-option-${p}`}
              onClick={() => onSelectPriority(p)}
              className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
            >
              <span className="inline-flex items-center gap-2">
                <PriorityFlagIcon className={PRIORITY_ICON_COLOR[p]} />
                <span>{t(`priorities.p${p}`)}</span>
              </span>
              {active && <ProjectIcon name="check" className="size-3.5 text-primary" />}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export interface MyWorkInlinePriorityPopoverProps {
  todoId: string;
  todoTitle: string;
  priority: TodoPriority;
  editable: boolean;
  pending: boolean;
  onSelectPriority: (priority: TodoPriority) => void;
}

export function MyWorkInlinePriorityPopover({
  todoId,
  todoTitle,
  priority,
  editable,
  pending,
  onSelectPriority,
}: MyWorkInlinePriorityPopoverProps) {
  const t = useTranslations('myWork');
  const [open, setOpen] = useState(false);

  if (!editable) {
    if (priority === 4) return null;
    const label = t(`priorities.p${priority}`);
    return (
      <Badge variant={PRIORITY_BADGE_VARIANT[priority]} aria-label={label} data-testid="todo-priority-badge">
        <PriorityFlagIcon />
        {t('priorityShort', { level: String(priority) })}
      </Badge>
    );
  }

  const priorityLabel = t(`priorities.p${priority}`);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            disabled={pending}
            data-testid={`todo-inline-priority-trigger-${todoId}`}
            className="inline-flex shrink-0 items-center rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 max-md:px-1"
          />
        }
      >
        {priority < 4 ? (
          <Badge variant={PRIORITY_BADGE_VARIANT[priority]} data-testid="todo-priority-badge">
            <PriorityFlagIcon />
            {t('priorityShort', { level: String(priority) })}
          </Badge>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-xs text-muted-foreground transition-opacity hover:border-border hover:bg-muted/60 hover:text-foreground md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
            <PriorityFlagIcon />
            <span>{t('priorityShort', { level: String(priority) })}</span>
          </span>
        )}
        <span className="sr-only">
          {' '}
          {t('inlinePriority.changeAria', { title: todoTitle, priority: priorityLabel })}
        </span>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-48 p-2">
        <MyWorkInlinePriorityMenu
          currentPriority={priority}
          pending={pending}
          onSelectPriority={(next) => {
            setOpen(false);
            if (next !== priority) onSelectPriority(next);
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

export interface MyWorkInlineDueMenuProps {
  todoTitle: string;
  dueOn: string | null;
  today: string;
  tomorrow: string;
  thisWeekend: string;
  nextMonday: string;
  locale: Locale;
  pending: boolean;
  onSelectDueOn: (dueOn: string | null) => void;
  onClose: () => void;
}

/** Pure due-date quick-picker menu exported for SSR unit tests and Popover content. */
export function MyWorkInlineDueMenu({
  todoTitle,
  dueOn,
  today,
  tomorrow,
  thisWeekend,
  nextMonday,
  locale,
  pending,
  onSelectDueOn,
  onClose,
}: MyWorkInlineDueMenuProps) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const dayHint = (day: string) => `${formatDayBucketWeekday(day, locale)} ${formatDayBucketShort(day, locale)}`;
  const selectPreset = (nextDueOn: string | null) => {
    onClose();
    onSelectDueOn(nextDueOn);
  };

  return (
    <div data-testid="todo-inline-due-popover" className="space-y-1">
      <p className="px-2 py-1 text-xs font-semibold text-foreground">{t('inlineDue.title')}</p>
      <div className="flex flex-col gap-0.5">
        <Button
          type="button"
          variant={dueOn === today ? 'secondary' : 'ghost'}
          size="sm"
          disabled={pending}
          data-testid="todo-inline-due-today"
          onClick={() => selectPreset(today)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.todayOption')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(today)}</span>
        </Button>
        <Button
          type="button"
          variant={dueOn === tomorrow ? 'secondary' : 'ghost'}
          size="sm"
          disabled={pending}
          data-testid="todo-inline-due-tomorrow"
          onClick={() => selectPreset(tomorrow)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.tomorrow')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(tomorrow)}</span>
        </Button>
        <Button
          type="button"
          variant={dueOn === thisWeekend ? 'secondary' : 'ghost'}
          size="sm"
          disabled={pending}
          data-testid="todo-inline-due-weekend"
          onClick={() => selectPreset(thisWeekend)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.thisWeekend')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(thisWeekend)}</span>
        </Button>
        <Button
          type="button"
          variant={dueOn === nextMonday ? 'secondary' : 'ghost'}
          size="sm"
          disabled={pending}
          data-testid="todo-inline-due-next-monday"
          onClick={() => selectPreset(nextMonday)}
          className="h-8 w-full justify-between px-2 text-xs font-normal max-md:min-h-11"
        >
          <span>{t('reschedule.nextMondayOption')}</span>
          <span className="text-xs text-subtle-foreground tabular-nums">{dayHint(nextMonday)}</span>
        </Button>
        {dueOn !== null && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={pending}
            data-testid="todo-inline-due-clear"
            onClick={() => selectPreset(null)}
            className="h-8 w-full justify-start gap-1.5 px-2 text-xs font-normal text-destructive hover:text-destructive max-md:min-h-11"
          >
            <ProjectIcon name="remove" className="size-3.5" />
            <span>{t('inlineDue.clear')}</span>
          </Button>
        )}
      </div>
      <div className="my-1 border-t border-border" />
      <div className="flex items-center gap-1 pt-0.5">
        <DateInput
          value={dueOn ?? ''}
          onChange={(next) => {
            if (next === '' || /^\d{4}-\d{2}-\d{2}$/.test(next)) {
              onSelectDueOn(next || null);
            }
          }}
          aria-label={t('dueOnFor', { title: todoTitle })}
          className="w-36"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={common('close')}
          onClick={onClose}
          className="max-md:min-h-11 max-md:min-w-11"
        >
          <ProjectIcon name="remove" className="size-3" />
        </Button>
      </div>
    </div>
  );
}

export interface MyWorkInlineDuePopoverProps {
  todoTitle: string;
  dueOn: string | null;
  today: string;
  tomorrow: string;
  thisWeekend: string;
  nextMonday: string;
  locale: Locale;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: boolean;
  onSelectDueOn: (dueOn: string | null) => void;
}

export function MyWorkInlineDuePopover({
  todoTitle,
  dueOn,
  today,
  tomorrow,
  thisWeekend,
  nextMonday,
  locale,
  open,
  onOpenChange,
  pending,
  onSelectDueOn,
}: MyWorkInlineDuePopoverProps) {
  const t = useTranslations('myWork');

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={pending}
            aria-label={t('dueOnFor', { title: todoTitle })}
            data-testid="todo-inline-due-trigger"
            className="text-muted-foreground opacity-70 hover:opacity-100 max-md:min-h-11 max-md:min-w-11"
          />
        }
      >
        <ProjectIcon name="calendar" className="size-3.5" />
      </PopoverTrigger>
      <PopoverContent className="w-60 p-2" align="end">
        <MyWorkInlineDueMenu
          todoTitle={todoTitle}
          dueOn={dueOn}
          today={today}
          tomorrow={tomorrow}
          thisWeekend={thisWeekend}
          nextMonday={nextMonday}
          locale={locale}
          pending={pending}
          onSelectDueOn={onSelectDueOn}
          onClose={() => onOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
