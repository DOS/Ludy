// "Việc của tôi" (My work, issues #1673 and #1674, notes plan docs/plan/notes.md §3.10, steps N4 and N5): the member's
// own to-dos, which nobody else in the org reads (ADR-0037), and the open tasks of the positions they hold, marked
// "Việc nhóm". Open ones sit in the groups Quá hạn, Hôm nay, 7 ngày tới, Sau đó and Không hạn, by the due day, the
// to-dos in the member's own order; done ones and the trash have their own tabs. Quick add at the top saves on Enter;
// N, J, K, X and E work the to-dos from the keyboard (DESIGN.md §5.2). A to-do can be handed over to a position as a
// team task, after the member confirms the text the team will read.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  TODO_DURATION_PRESETS,
  TODO_LIST_COLORS,
  TODO_LIST_NAME_MAX,
  TODO_LIST_SECTION_NAME_MAX,
  TODO_LIST_SECTIONS_MAX,
  TODO_RECURRENCE_FREQS,
  TODO_RECURRENCE_INTERVAL_MAX,
  addTodoLocalDays,
  nextMondayFrom,
  nextTodoOccurrenceDate,
  zonedDate,
  type MyWorkTask,
  type NoteSummary,
  type Todo,
  type TodoCompleteResult,
  type TodoFilterCriteria,
  type TodoFilterSummary,
  type TodoListColor,
  type TodoListSectionInput,
  type TodoListSort,
  type TodoListSummary,
  type TodoListView,
  type TodoPriority,
  type TodoRecurrence,
  type TodoRecurrenceFreq,
  type TodoSourceNote,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { MyWorkDayStrip } from '../components/my-work-day-strip.tsx';
import type { ActiveSmartFilter, SmartFilterFormValue } from '../components/my-work/my-work-smart-filters.tsx';
import { MY_WORK_LIST_COLOR_DOT, MyWorkToolbar, type MyWorkTab } from '../components/my-work/my-work-toolbar.tsx';
import { MyWorkInlineDuePopover, MyWorkInlinePriorityPopover } from '../components/my-work/my-work-inline-popovers.tsx';
import { OverdueReschedulePopover } from '../components/my-work/overdue-reschedule-popover.tsx';
import { notesInstalled, refreshNotes } from '../components/notes-panel.tsx';
import { MyOnboardingSopCard } from '../components/notes/my-onboarding-sop-card.tsx';
import { TimeInput } from '../components/time-input.tsx';
import { TodoPriorityCheckbox } from '../components/todo-priority-checkbox.tsx';
import { Empty, ErrorText, ListSkeleton } from '../components/ui.tsx';
import { TaskChecklistBadge } from '../components/task-checklist.tsx';
import { TodoQuickAddBar } from '../components/todo-quick-add.tsx';
import { TeamworkMobileQuickBar } from '../components/projects/teamwork-mobile-quick-bar.tsx';

const LazyMyWorkCalendarSyncBar = lazy(() =>
  import('../components/my-work-calendar-sync-bar.tsx').then((m) => ({
    default: m.MyWorkCalendarSyncBar,
  })),
);
const LazyMyWorkSplitCalendarRail = lazy(() =>
  import('../components/my-work-split-calendar-rail.tsx').then((m) => ({
    default: m.MyWorkSplitCalendarRail,
  })),
);
const LazyMyWorkVyPlannerPanel = lazy(() =>
  import('../components/my-work-vy-planner.tsx').then((m) => ({
    default: m.MyWorkVyPlannerPanel,
  })),
);
const LazyMyWorkFocusBar = lazy(() =>
  import('../components/my-work/my-work-focus-bar.tsx').then((m) => ({
    default: m.MyWorkFocusBar,
  })),
);
const LazyMyWorkSmartFilterDialog = lazy(() =>
  import('../components/my-work/my-work-smart-filters.tsx').then((m) => ({
    default: m.MyWorkSmartFilterDialog,
  })),
);
const LazyMyWorkShortcutsDialog = lazy(() =>
  import('../components/my-work/my-work-shortcuts-dialog.tsx').then((m) => ({
    default: m.MyWorkShortcutsDialog,
  })),
);
const LazyMyWorkShutdownModal = lazy(() =>
  import('../components/my-work/my-work-shutdown-modal.tsx').then((m) => ({
    default: m.MyWorkShutdownModal,
  })),
);
const LazyMyWorkTimeboxCalendar = lazy(() =>
  import('../components/my-work/my-work-timebox-calendar.tsx').then((m) => ({
    default: m.MyWorkTimeboxCalendar,
  })),
);
const LazyNoteImportDialog = lazy(() =>
  import('../components/note-import-dialog.tsx').then((m) => ({
    default: m.NoteImportDialog,
  })),
);
const LazyTodoDetailModal = lazy(() =>
  import('../components/todo-detail-modal.tsx').then((m) => ({
    default: m.TodoDetailModal,
  })),
);
const LazyTodoFeedDialog = lazy(() =>
  import('../components/todo-feed-dialog.tsx').then((m) => ({
    default: m.TodoFeedDialog,
  })),
);
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { isModuleOff } from '../lib/errors.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { dismissToast, toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../lib/cache-epoch.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../lib/notes-cache-guard.ts';
import { findNextFreeTimeboxSlot, vietnamHolidaysForDays } from '../lib/my-work-timebox.ts';
import {
  applyOptimisticTodoComplete,
  applyOptimisticTodoQuickUpdate,
  applyOptimisticTodoReorder,
  applyOptimisticTodoReopen,
  applyOptimisticTodoReschedule,
  applyOptimisticTodoRestore,
  applyOptimisticTodoTimeblock,
  applyOptimisticTodoUntimeblock,
  collectTodoCalendarEventIds,
  enqueueTodoTx,
  findTodoInCaches,
  getReconciledTodoId,
  isOptimisticTodoId,
  isTodoOptimisticDirty,
  readFreshCachedTodoForQuickUpdate,
  rollbackTodoTx,
  settleTodoTx,
  subscribeReconciledTodoIds,
  type TodoTxHandle,
} from '../lib/my-work-optimistic.ts';
import {
  browserTimeZone,
  calendarDayRange,
  chunkTodoIds,
  filterMyWork,
  focusBlockDefaultsForTask,
  formatDayBucketShort,
  formatDayBucketWeekday,
  groupTodosBySection,
  groupUpcomingAgenda,
  localDueDayOfTask,
  matchesMyWorkSearchQuery,
  mergeMyWorkCalendarItems,
  moveTarget,
  myWorkProjects,
  stepSelection,
  thisWeekendFrom,
  todoRecurrencePreset,
  type MyWorkCalendarItem,
  type MyWorkCalendarMode,
  type TodoRecurrencePreset,
  type UpcomingHorizon,
} from '../lib/my-work.ts';
import { matchMyWorkKeyboardShortcut, type MyWorkKeyboardAction } from '../lib/my-work-keyboard.ts';
import {
  BUILTIN_SMART_FILTERS,
  DEFAULT_SMART_FILTER_COLOR,
  applySmartFilterCriteria,
  buildCriteriaFromCurrentFilters,
  computeWeeklyStreak,
} from '../lib/my-work-smart-filters.ts';
import {
  MY_WORK_NAV_SELECT_EVENT,
  buildMyWorkHref,
  clearPendingMyWorkNav,
  notifyMyWorkNavSelect,
  parseMyWorkCalendarSearch,
  parseMyWorkSearch,
  peekPendingMyWorkNav,
  useMyWorkLayoutMode,
  useMyWorkSplitCalendar,
  type MyWorkNavSelection,
} from '../lib/my-work-prefs.ts';
import {
  DEFAULT_MY_WORK_DISPLAY_PREFS,
  myWorkTableGridClass,
  readMyWorkDisplayPrefs,
  writeMyWorkDisplayPrefs,
  type MyWorkDisplayPrefs,
  type MyWorkDisplayProperties,
} from '../lib/my-work-display-prefs.ts';
import {
  buildMyWorkGroups,
  sortMyWorkTodos,
  type MyWorkDisplayGroup,
} from '../lib/my-work-grouping.ts';
import {
  FOCUS_CUSTOM_MAX_MINUTES,
  FOCUS_CUSTOM_MIN_MINUTES,
  advanceFocusPhase,
  clearFocusSession,
  computeRemainingSeconds,
  createFocusSession,
  formatFocusCountdown,
  pauseFocusSession,
  readFocusSession,
  resumeFocusSession,
  writeFocusSession,
  type MyWorkFocusSession,
} from '../lib/my-work-focus-timer.ts';
import { tagCounts } from '../lib/notes.ts';
import { buildMeetingPrepNoteDraft, findExistingMeetingPrepNote } from '../lib/notes-meeting-bridge.ts';
import { PROJECT_WEEKLY_STATUS_QUERY_PREFIX, projectsInstalled } from '../lib/projects.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { taskTitleText } from '../lib/task-title.ts';

const LIST_COLOR_DOT = MY_WORK_LIST_COLOR_DOT;
const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect;

interface PendingOptimisticComplete {
  tempId: string;
  originEpoch: number;
  originSlug: string;
  title: string;
  dueOn: string | null;
  timeZone: string;
  recurrence: TodoRecurrence | null;
}

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
};

// A result toast in the action's verb with an undo (DESIGN.md §4.5, #2003): the undo runs the inverse command, says it
// did, or why it could not, and reads the lists again. The inverse goes to the org the action ran in (clientForOrg),
// since the toast outlives a switch to another org.
function toastWithUndo(
  said: string,
  undone: string,
  inverse: () => Promise<boolean | undefined>,
  labels: { undo: string; failed: (reason: string) => string },
): number {
  const undo = async () => {
    try {
      const applied = await inverse();
      if (applied !== false) toast(undone);
    } catch (error) {
      toast(labels.failed(errorMessage(error)), 'error');
    }
  };
  return toast(said, 'success', { action: { label: labels.undo, run: () => void undo() } });
}

function isTodoRevisionConflict(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'TODO_REVISION_CONFLICT';
}

async function runSerializedTodoBatchRpc<T>(
  chains: Map<string, Promise<unknown>>,
  orgSlug: string,
  todoIds: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const keys = [...new Set(todoIds)].map((id) => `${orgSlug}:${id}`);
  if (keys.length === 0) return fn();
  const prev = Promise.all(keys.map((key) => (chains.get(key) ?? Promise.resolve()).catch(() => undefined)));
  const next = prev.then(fn);
  for (const key of keys) chains.set(key, next);
  try {
    return await next;
  } finally {
    for (const key of keys) {
      if (chains.get(key) === next) chains.delete(key);
    }
  }
}
type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;
// The most to-dos one list shows; a longer list says so.
const LIST_LIMIT = 500;

function DueChip({
  todo,
  showDue = true,
  showTimeblock = true,
}: {
  todo: TodoSummary;
  showDue?: boolean | undefined;
  showTimeblock?: boolean | undefined;
}) {
  const t = useTranslations('myWork');
  const f = useFormat();
  const hasDue = showDue && todo.dueOn !== null;
  const hasTimeblock = showTimeblock && Boolean(todo.dueTime && todo.durationMinutes !== null);
  if (!hasDue && !hasTimeblock) return null;
  const label = todo.dueOn !== null
    ? (todo.dueTime ? t('dueAt', { day: f.date(todo.dueOn), time: todo.dueTime }) : f.date(todo.dueOn))
    : '';
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {hasDue && (
        <span
          data-testid="todo-due"
          className={cn(
            'inline-flex items-center text-xs tabular-nums',
            todo.overdue ? 'font-medium text-destructive' : 'text-muted-foreground',
          )}
        >
          {todo.overdue && <span className="sr-only">{t('overdue')}: </span>}
          {label}
        </span>
      )}
      {hasTimeblock && todo.dueTime && todo.durationMinutes !== null && (
        <span
          data-testid="todo-timeblock-badge"
          className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-foreground tabular-nums"
        >
          {t('timeblock.badge', { time: todo.dueTime, minutes: todo.durationMinutes })}
        </span>
      )}
    </span>
  );
}

function DeadlineChip({ deadlineDate, today }: { deadlineDate: string | null; today: string }) {
  const t = useTranslations('myWork');
  const f = useFormat();
  if (!deadlineDate) return null;
  const toneClass =
    deadlineDate < today
      ? 'font-medium text-destructive'
      : deadlineDate === today
        ? 'font-medium text-warning'
        : 'text-muted-foreground';
  return (
    <span className={cn('inline-flex items-center gap-1 text-xs tabular-nums', toneClass)} data-testid="todo-deadline">
      <ProjectIcon name="flag" className="size-3 shrink-0" />
      <span className="sr-only">{t('fieldDeadline')}: </span>
      {f.date(deadlineDate)}
    </span>
  );
}

/** Compact recurring schedule indicator on a personal to-do row or editor (#3557). */
export function TodoRecurrenceBadge({ recurrence }: { recurrence: TodoRecurrence | null | undefined }) {
  const t = useTranslations('myWork');
  if (!recurrence) return null;
  let label: string;
  if (recurrence.freq === 'daily') {
    label = recurrence.interval === 1 ? t('recurrence.badgeDaily') : t('recurrence.badgeDailyMultiple', { n: String(recurrence.interval) });
  } else if (recurrence.freq === 'weekly') {
    label = recurrence.interval === 1 ? t('recurrence.badgeWeekly') : t('recurrence.badgeWeeklyMultiple', { n: String(recurrence.interval) });
  } else if (recurrence.byMonthDay === -1) {
    label = recurrence.interval === 1 ? t('recurrence.badgeMonthEnd') : t('recurrence.badgeMonthEndMultiple', { n: String(recurrence.interval) });
  } else {
    label = recurrence.interval === 1 ? t('recurrence.badgeMonthly') : t('recurrence.badgeMonthlyMultiple', { n: String(recurrence.interval) });
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground" data-testid="todo-recurrence-badge">
      <RepeatIcon aria-hidden="true" className="size-3 shrink-0" />
      <span>{label}</span>
    </span>
  );
}

const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;
const MONTH_DAYS = Array.from({ length: 31 }, (_, i) => i + 1);
const TODO_DRAG_MIME = 'application/x-ludy-todo';

/** Recurrence selector in the personal to-do editor (#3557). */
export function TodoRecurrenceField({ value, onChange }: { value: TodoRecurrence | null; onChange: (next: TodoRecurrence | null) => void }) {
  const t = useTranslations('myWork');
  const [customOpen, setCustomOpen] = useState(() => todoRecurrencePreset(value) === 'custom');
  const [intervalText, setIntervalText] = useState(() => String(value?.interval ?? 1));
  const preset: TodoRecurrencePreset = customOpen && value ? 'custom' : todoRecurrencePreset(value);

  useEffect(() => {
    if (value) setIntervalText(String(value.interval));
  }, [value?.interval]);

  const handlePresetChange = (nextPreset: TodoRecurrencePreset) => {
    if (nextPreset === 'none') {
      setCustomOpen(false);
      onChange(null);
    } else if (nextPreset === 'daily') {
      setCustomOpen(false);
      onChange({ freq: 'daily', interval: 1 });
    } else if (nextPreset === 'weekly') {
      setCustomOpen(false);
      onChange({ freq: 'weekly', interval: 1 });
    } else if (nextPreset === 'monthly') {
      setCustomOpen(false);
      onChange({ freq: 'monthly', interval: 1 });
    } else if (nextPreset === 'monthEnd') {
      setCustomOpen(false);
      onChange({ freq: 'monthly', interval: 1, byMonthDay: -1 });
    } else {
      setCustomOpen(true);
      onChange(value ?? { freq: 'weekly', interval: 2 });
    }
  };

  const unitLabel = value
    ? value.freq === 'daily'
      ? t('recurrence.daysUnit')
      : value.freq === 'weekly'
        ? t('recurrence.weeksUnit')
        : t('recurrence.monthsUnit')
    : '';

  return (
    <div className="space-y-2 rounded-md border border-border p-3" data-testid="todo-recurrence-field">
      <label className="block text-xs">
        <span className="text-subtle-foreground">{t('recurrence.label')}</span>
        <NativeSelect
          value={preset}
          onChange={(e) => handlePresetChange(e.target.value as TodoRecurrencePreset)}
          className="mt-1 h-9 w-full text-xs sm:h-8"
          aria-label={t('recurrence.label')}
          data-testid="todo-recurrence-preset"
        >
          <NativeSelectOption value="none">{t('recurrence.none')}</NativeSelectOption>
          <NativeSelectOption value="daily">{t('recurrence.daily')}</NativeSelectOption>
          <NativeSelectOption value="weekly">{t('recurrence.weekly')}</NativeSelectOption>
          <NativeSelectOption value="monthly">{t('recurrence.monthly')}</NativeSelectOption>
          <NativeSelectOption value="monthEnd">{t('recurrence.monthEnd')}</NativeSelectOption>
          <NativeSelectOption value="custom">{t('recurrence.custom')}</NativeSelectOption>
        </NativeSelect>
      </label>
      {preset === 'custom' && value && (
        <div className="grid gap-3 pt-1 sm:grid-cols-2" data-testid="todo-recurrence-custom">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('recurrence.freqLabel')}</span>
            <NativeSelect
              value={value.freq}
              onChange={(e) => onChange({ freq: e.target.value as TodoRecurrenceFreq, interval: value.interval })}
              className="mt-1 h-9 w-full text-xs sm:h-8"
              aria-label={t('recurrence.freqLabel')}
              data-testid="todo-recurrence-freq"
            >
              {TODO_RECURRENCE_FREQS.map((freq) => (
                <NativeSelectOption key={freq} value={freq}>
                  {freq === 'daily' ? t('recurrence.freqDaily') : freq === 'weekly' ? t('recurrence.freqWeekly') : t('recurrence.freqMonthly')}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('recurrence.intervalLabel')}</span>
            <div className="mt-1 flex items-center gap-2">
              <Input
                type="number"
                min={1}
                max={TODO_RECURRENCE_INTERVAL_MAX}
                value={intervalText}
                onChange={(e) => {
                  const text = e.target.value;
                  setIntervalText(text);
                  const raw = Number.parseInt(text, 10);
                  if (Number.isFinite(raw) && raw >= 1 && raw <= TODO_RECURRENCE_INTERVAL_MAX) {
                    onChange({ ...value, interval: raw });
                  }
                }}
                onBlur={() => {
                  const raw = Number.parseInt(intervalText, 10);
                  const clamped = Number.isFinite(raw) ? Math.min(TODO_RECURRENCE_INTERVAL_MAX, Math.max(1, raw)) : value.interval;
                  setIntervalText(String(clamped));
                  if (clamped !== value.interval) onChange({ ...value, interval: clamped });
                }}
                aria-label={t('recurrence.intervalLabel')}
                className="h-9 w-20 tabular-nums sm:h-8"
                data-testid="todo-recurrence-interval"
              />
              <span className="text-xs text-subtle-foreground">{unitLabel}</span>
            </div>
          </label>
          {value.freq === 'weekly' && (
            <label className="block text-xs sm:col-span-2">
              <span className="text-subtle-foreground">{t('recurrence.weekdayLabel')}</span>
              <NativeSelect
                value={value.byWeekday === undefined ? '' : String(value.byWeekday)}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange(raw === '' ? { freq: 'weekly', interval: value.interval } : { freq: 'weekly', interval: value.interval, byWeekday: Number(raw) });
                }}
                className="mt-1 h-9 w-full text-xs sm:h-8"
                aria-label={t('recurrence.weekdayLabel')}
                data-testid="todo-recurrence-weekday"
              >
                <NativeSelectOption value="">{t('recurrence.weekdayAuto')}</NativeSelectOption>
                {WEEKDAYS.map((day) => (
                  <NativeSelectOption key={day} value={String(day)}>
                    {t(`recurrence.weekdays.d${day}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
          {value.freq === 'monthly' && (
            <label className="block text-xs sm:col-span-2">
              <span className="text-subtle-foreground">{t('recurrence.monthDayLabel')}</span>
              <NativeSelect
                value={value.byMonthDay === undefined ? '' : String(value.byMonthDay)}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange(raw === '' ? { freq: 'monthly', interval: value.interval } : { freq: 'monthly', interval: value.interval, byMonthDay: Number(raw) });
                }}
                className="mt-1 h-9 w-full text-xs sm:h-8"
                aria-label={t('recurrence.monthDayLabel')}
                data-testid="todo-recurrence-monthday"
              >
                <NativeSelectOption value="">{t('recurrence.monthDayAuto')}</NativeSelectOption>
                <NativeSelectOption value="-1">{t('recurrence.lastDayOfMonth')}</NativeSelectOption>
                {MONTH_DAYS.map((day) => (
                  <NativeSelectOption key={day} value={String(day)}>
                    {t('recurrence.dayNumber', { day: String(day) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
        </div>
      )}
    </div>
  );
}

interface ReschedulePromptState {
  todoIds: string[];
  bulk: boolean;
  dueOn: string;
}

function RescheduleDialog({
  state,
  tomorrow,
  nextMonday,
  pending,
  error,
  onDateChange,
  onClose,
  onConfirm,
}: {
  state: ReschedulePromptState | null;
  tomorrow: string;
  nextMonday: string;
  pending: boolean;
  error: unknown;
  onDateChange: (dueOn: string) => void;
  onClose: () => void;
  onConfirm: (dueOn: string) => void;
}) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  return (
    <Dialog open={state !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent closeLabel={common('close')} data-testid="reschedule-dialog">
        <DialogHeader>
          <DialogTitle>
            {state?.bulk ? t('reschedule.dialogBulkTitle', { count: state.todoIds.length }) : t('reschedule.dialogTitle')}
          </DialogTitle>
          <DialogDescription>{t('reschedule.dialogDesc')}</DialogDescription>
        </DialogHeader>
        {state && (
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (state.dueOn) onConfirm(state.dueOn);
            }}
          >
            <div className="flex flex-wrap gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => onDateChange(tomorrow)}>
                {t('reschedule.tomorrow')}
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => onDateChange(nextMonday)}>
                {t('reschedule.nextMonday')}
              </Button>
            </div>
            <label className="block text-xs" data-testid="reschedule-dialog-date">
              <span className="text-subtle-foreground">{t('reschedule.dateLabel')}</span>
              <DateInput value={state.dueOn} onChange={onDateChange} className="mt-1" aria-label={t('reschedule.dateLabel')} />
            </label>
            {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
            <DialogFooter>
              <DialogClose render={<Button type="button" variant="outline" />}>{common('cancel')}</DialogClose>
              <Button type="submit" loading={pending} disabled={!state.dueOn || pending} data-testid="reschedule-dialog-confirm">
                {t('reschedule.confirm')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Back-link chip in a My work row to the note a to-do was created from (step N7, #1676). */
export function TodoSourceBadge({ sourceNote, slug }: { sourceNote: TodoSourceNote | null | undefined; slug: string }) {
  const t = useTranslations('myWork');
  if (!sourceNote) return null;
  if (sourceNote.available) {
    return (
      <Link
        to="/$slug/notes"
        params={{ slug }}
        search={{ note: sourceNote.id }}
        data-testid="todo-source-note"
        aria-label={t('openSourceNote', { title: sourceNote.title ?? '' })}
        className={cn(
          'inline-flex min-w-6 max-md:min-w-11 max-w-full sm:max-w-44 items-center min-h-6 rounded px-1 py-0.5 text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          PHONE_TARGET,
        )}
      >
        <span className="truncate">{t('sourceNoteBadge', { title: sourceNote.title ?? '' })}</span>
      </Link>
    );
  }
  return (
    <span className="text-xs text-subtle-foreground" data-testid="todo-source-note-unavailable">
      {t('sourceNoteUnavailable')}
    </span>
  );
}

/** Back-link section in the to-do detail editor to its source note (step N7, #1676). */
export function TodoSourceDetail({ sourceNote, slug }: { sourceNote: TodoSourceNote | null | undefined; slug: string }) {
  const t = useTranslations('myWork');
  if (!sourceNote) return null;
  return (
    <section className="space-y-1 text-sm" data-testid="todo-editor-source-note">
      <h3 className="text-xs font-medium text-muted-foreground">{t('sourceNote')}</h3>
      {sourceNote.available ? (
        <Link
          to="/$slug/notes"
          params={{ slug }}
          search={{ note: sourceNote.id }}
          data-testid="todo-detail-source-note"
          className={cn('inline-flex min-w-6 max-md:min-w-11 max-w-full items-center min-h-6 text-link hover:underline', PHONE_TARGET)}
        >
          <span className="truncate">{sourceNote.title ?? ''}</span>
        </Link>
      ) : (
        <span className="text-subtle-foreground" data-testid="todo-detail-source-note-unavailable">
          {t('sourceNoteUnavailable')}
        </span>
      )}
    </section>
  );
}

function positionTitle(chart: Chart | undefined, id: string | null, root: string, unknown: string): string {
  if (id === null) return root;
  return chart?.positions.find((p) => p.id === id)?.title ?? unknown;
}

// A team task of a position the member holds (#1674): read here, worked on the task's own page.
export function TaskRow({
  task,
  slug,
  chart,
  projectsActive,
  properties = DEFAULT_MY_WORK_DISPLAY_PREFS.properties,
  selected = false,
  focusActive = false,
  onStartFocus,
}: {
  task: MyWorkTask;
  slug: string;
  chart: Chart | undefined;
  projectsActive: boolean;
  properties?: MyWorkDisplayProperties | undefined;
  selected?: boolean | undefined;
  focusActive?: boolean | undefined;
  onStartFocus?: (() => void) | undefined;
}) {
  const t = useTranslations('myWork');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  return (
    <li
      data-todo-id={task.id}
      data-testid="my-work-task"
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'group flex flex-wrap items-center gap-3 px-3 py-2 hover:bg-muted/25',
        selected && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
      )}
    >
      <Badge variant="secondary">{t('teamTask')}</Badge>
      <Link
        to="/$slug/tasks/$id"
        params={{ slug, id: task.id }}
        className={cn('inline-flex min-w-[min(10rem,100%)] max-w-full flex-1 items-center min-h-6 text-sm text-link hover:underline', PHONE_TARGET)}
      >
        <span className="truncate">{taskTitleText(task)}</span>
      </Link>
      {properties.list && projectsActive && task.project && (
        <Link
          to="/$slug/projects/$id"
          params={{ slug, id: task.project.id }}
          data-testid="my-work-task-project"
          className={cn(
            'inline-flex min-w-6 max-md:min-w-11 max-w-full sm:max-w-44 items-center min-h-6 rounded px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
            PHONE_TARGET,
          )}
        >
          <span className="truncate">{task.project.name}</span>
        </Link>
      )}
      {task.tainted && (
        <Tooltip>
          <TooltipTrigger render={<Badge variant="warning" />}>{tt('tainted')}</TooltipTrigger>
          <TooltipContent>{tt('taintedHint')}</TooltipContent>
        </Tooltip>
      )}
      <span className="text-xs text-subtle-foreground">{positionTitle(chart, task.positionId, rootAssignee, tt('unknownPosition'))}</span>
      {properties.steps && task.steps && task.steps.total > 0 && (
        <TaskChecklistBadge
          steps={task.steps}
          label={t('stepsDone', { done: String(task.steps.done), total: String(task.steps.total) })}
        />
      )}
      {properties.due && task.due && (
        <span className={cn('text-xs tabular-nums', task.overdue ? 'font-medium text-destructive' : 'text-muted-foreground')}>
          {task.overdue && <span className="sr-only">{t('overdue')}: </span>}
          {f.dateTime(task.due)}
        </span>
      )}
      {onStartFocus && (
        <Button
          type="button"
          variant={focusActive ? 'secondary' : 'ghost'}
          size="icon-xs"
          data-testid={`my-work-focus-trigger-${task.id}`}
          aria-label={t('focus.startFor', { title: taskTitleText(task) })}
          onClick={onStartFocus}
          className={cn(
            'shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11',
            !focusActive && 'transition-opacity motion-reduce:transition-none md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100',
          )}
        >
          <ProjectIcon name="play" className="size-3.5" />
        </Button>
      )}
    </li>
  );
}

export function TaskTableRow({
  task,
  slug,
  chart,
  projectsActive,
  properties = DEFAULT_MY_WORK_DISPLAY_PREFS.properties,
  showListCol = properties.list,
  showActionsCol = true,
  deadlineCellVis = 'hidden lg:block',
  listCellVis = 'hidden lg:block',
  tableGridClass,
  selected = false,
  focusActive = false,
  onStartFocus,
}: {
  task: MyWorkTask;
  slug: string;
  chart: Chart | undefined;
  projectsActive: boolean;
  properties?: MyWorkDisplayProperties | undefined;
  showListCol?: boolean | undefined;
  showActionsCol?: boolean | undefined;
  deadlineCellVis?: string | undefined;
  listCellVis?: string | undefined;
  tableGridClass: string;
  selected?: boolean | undefined;
  focusActive?: boolean | undefined;
  onStartFocus?: (() => void) | undefined;
}) {
  const t = useTranslations('myWork');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  return (
    <div
      role="row"
      data-todo-id={task.id}
      data-testid="my-work-task"
      aria-current={selected ? 'true' : undefined}
      className={cn(
        tableGridClass,
        'group border-b border-border/60 last:border-b-0 hover:bg-muted/25',
        selected && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
      )}
    >
      <div role="cell" className="min-w-0 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{t('teamTask')}</Badge>
          <Link
            to="/$slug/tasks/$id"
            params={{ slug, id: task.id }}
            className={cn('inline-flex min-w-[min(10rem,100%)] max-w-full flex-1 items-center min-h-6 text-sm text-link hover:underline', PHONE_TARGET)}
          >
            <span className="truncate">{taskTitleText(task)}</span>
          </Link>
          {properties.list && projectsActive && task.project && (
            <Link
              to="/$slug/projects/$id"
              params={{ slug, id: task.project.id }}
              data-testid="my-work-task-project"
              className={cn(
                'inline-flex min-w-6 max-md:min-w-11 max-w-full sm:max-w-44 items-center min-h-6 rounded px-1 py-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                PHONE_TARGET,
              )}
            >
              <span className="truncate">{task.project.name}</span>
            </Link>
          )}
          {task.tainted && (
            <Tooltip>
              <TooltipTrigger render={<Badge variant="warning" />}>{tt('tainted')}</TooltipTrigger>
              <TooltipContent>{tt('taintedHint')}</TooltipContent>
            </Tooltip>
          )}
          <span className="text-xs text-subtle-foreground">{positionTitle(chart, task.positionId, rootAssignee, tt('unknownPosition'))}</span>
          {properties.steps && task.steps && task.steps.total > 0 && (
            <TaskChecklistBadge
              steps={task.steps}
              label={t('stepsDone', { done: String(task.steps.done), total: String(task.steps.total) })}
            />
          )}
        </div>
      </div>
      {properties.due && (
        <div role="cell" className="px-2 py-1.5 whitespace-nowrap">
          {task.due ? (
            <span className={cn('text-xs tabular-nums', task.overdue ? 'font-medium text-destructive' : 'text-muted-foreground')}>
              {task.overdue && <span className="sr-only">{t('overdue')}: </span>}
              {f.dateTime(task.due)}
            </span>
          ) : (
            <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
          )}
        </div>
      )}
      {properties.deadline && (
        <div role="cell" className={cn(deadlineCellVis, 'px-2 py-1.5 whitespace-nowrap')}>
          <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
        </div>
      )}
      {showListCol && (
        <div role="cell" className={cn(listCellVis, 'px-2 py-1.5 whitespace-nowrap')}>
          <span className="text-xs text-subtle-foreground">{t('teamTask')}</span>
        </div>
      )}
      {showActionsCol && (
        <div role="cell" className="flex items-center justify-end gap-1 px-3 pb-2 max-md:col-span-full md:px-2 md:py-1.5">
          {onStartFocus && (
            <Button
              type="button"
              variant={focusActive ? 'secondary' : 'ghost'}
              size="icon-xs"
              data-testid={`my-work-focus-trigger-${task.id}`}
              aria-label={t('focus.startFor', { title: taskTitleText(task) })}
              onClick={onStartFocus}
              className={cn(
                'shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11',
                !focusActive && 'transition-opacity motion-reduce:transition-none md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100',
              )}
            >
              <ProjectIcon name="play" className="size-3.5" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function ListEditDialog({
  mode,
  list,
  open,
  onOpenChange,
  onDeleted,
  onCreated,
}: {
  mode: 'create' | 'edit';
  list: TodoListSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDeleted: (deletedId: string) => void;
  onCreated: (createdId: string) => void;
}) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const [name, setName] = useState(list?.name ?? '');
  const [color, setColor] = useState<TodoListColor | null>(list?.color ?? null);
  const [sections, setSections] = useState<TodoListSectionInput[]>(list?.sections ?? []);
  const [newSection, setNewSection] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(list?.name ?? '');
    setColor(list?.color ?? null);
    setSections(list?.sections ?? []);
    setNewSection('');
    setConfirmDelete(false);
  }, [open, list]);

  const create = useMutation({
    mutationFn: (v: { name: string; color: TodoListColor | null; sections: TodoListSectionInput[] }) =>
      client.notes.todos.lists.create({ name: v.name, color: v.color, sections: v.sections }),
    onSuccess: (res, v) => {
      refresh();
      toast(t('listCreatedToast', { name: v.name }), 'success');
      onCreated(res.listId);
      onOpenChange(false);
    },
  });

  const update = useMutation({
    mutationFn: (v: { listId: string; revision: number; name: string; color: TodoListColor | null; sections: TodoListSectionInput[] }) =>
      client.notes.todos.lists.update(v),
    onSuccess: (_res, v) => {
      refresh();
      toast(t('listUpdatedToast', { name: v.name }), 'success');
      onOpenChange(false);
    },
  });

  const remove = useMutation({
    mutationFn: (listId: string) => client.notes.todos.lists.delete({ listId }),
    onSuccess: (_res, listId) => {
      refresh();
      toast(t('listDeletedToast', { name: list?.name ?? name }), 'success');
      onDeleted(listId);
      onOpenChange(false);
    },
  });

  const addSection = () => {
    const trimmed = newSection.trim();
    if (!trimmed || sections.length >= TODO_LIST_SECTIONS_MAX) return;
    setSections([...sections, { name: trimmed }]);
    setNewSection('');
  };

  const moveSection = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= sections.length) return;
    const copy = [...sections];
    const [picked] = copy.splice(index, 1);
    if (!picked) return;
    copy.splice(target, 0, picked);
    setSections(copy);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const cleanSections = sections
      .map((s) => ({ ...(s.id ? { id: s.id } : {}), name: s.name.trim() }))
      .filter((s) => s.name !== '');
    if (mode === 'create' || !list) {
      if (!create.isPending) create.mutate({ name: trimmed, color, sections: cleanSections });
    } else if (!update.isPending) {
      update.mutate({ listId: list.id, revision: list.revision, name: trimmed, color, sections: cleanSections });
    }
  };

  const busy = create.isPending || update.isPending || remove.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === 'create' ? t('newList') : t('editList')}</DialogTitle>
          <DialogDescription className="sr-only">{mode === 'create' ? t('newList') : t('editList')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('listNameLabel')}</span>
            <Input
              autoFocus
              required
              maxLength={TODO_LIST_NAME_MAX}
              placeholder={t('newListPlaceholder')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="list-dialog-name"
              className="mt-1"
            />
          </label>
          <div className="space-y-1.5 text-xs">
            <span className="block text-subtle-foreground">{t('listColorLabel')}</span>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant={color === null ? 'secondary' : 'outline'}
                aria-pressed={color === null}
                onClick={() => setColor(null)}
              >
                {t('listColorNone')}
              </Button>
              {TODO_LIST_COLORS.map((c) => (
                <Button
                  key={c}
                  type="button"
                  size="sm"
                  variant={color === c ? 'secondary' : 'outline'}
                  aria-pressed={color === c}
                  onClick={() => setColor(c)}
                  data-testid={`list-color-${c}`}
                >
                  <span className={cn('size-2.5 rounded-full', LIST_COLOR_DOT[c])} aria-hidden="true" />
                  {t(`listColors.${c}`)}
                </Button>
              ))}
            </div>
          </div>
          <fieldset className="space-y-2">
            <legend className="text-xs text-subtle-foreground">{t('sectionsTitle')}</legend>
            {sections.length > 0 && (
              <ul className="space-y-1.5">
                {sections.map((s, i) => (
                  <li key={s.id ?? `new-${i}`} className="flex items-center gap-1.5" data-testid="list-dialog-section-row">
                    <Input
                      aria-label={t('renameSection')}
                      maxLength={TODO_LIST_SECTION_NAME_MAX}
                      value={s.name}
                      onChange={(e) => setSections(sections.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                      className="h-8 text-xs"
                    />
                    <Button type="button" size="icon-xs" variant="ghost" disabled={i === 0} aria-label={t('moveSectionUp', { name: s.name })} onClick={() => moveSection(i, -1)}>
                      <ProjectIcon name="arrowUp" className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      disabled={i === sections.length - 1}
                      aria-label={t('moveSectionDown', { name: s.name })}
                      onClick={() => moveSection(i, 1)}
                    >
                      <ProjectIcon name="arrowDown" className="size-3.5" />
                    </Button>
                    <Button
                      type="button"
                      size="icon-xs"
                      variant="ghost"
                      aria-label={t('removeSection', { name: s.name })}
                      onClick={() => setSections(sections.filter((_, j) => j !== i))}
                    >
                      <ProjectIcon name="remove" className="size-3.5" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <Input
                aria-label={t('addSectionPlaceholder')}
                placeholder={t('addSectionPlaceholder')}
                maxLength={TODO_LIST_SECTION_NAME_MAX}
                value={newSection}
                onChange={(e) => setNewSection(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    if (isImeComposing(e)) return;
                    e.preventDefault();
                    addSection();
                  }
                }}
                data-testid="list-dialog-new-section"
                className="h-8 text-xs"
              />
              <Button type="button" size="sm" variant="outline" onClick={addSection} disabled={!newSection.trim() || sections.length >= TODO_LIST_SECTIONS_MAX} data-testid="list-dialog-add-section">
                {t('addSection')}
              </Button>
            </div>
          </fieldset>
          {mode === 'edit' && list && confirmDelete && (
            <Alert className="border-destructive/30 bg-destructive/5">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span>{t('deleteListHint', { name: list.name })}</span>
                <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => remove.mutate(list.id)} data-testid="list-dialog-confirm-delete">
                  {t('deleteListConfirm')}
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {(create.error || update.error || remove.error) && <ErrorText>{errorMessage(create.error ?? update.error ?? remove.error)}</ErrorText>}
          <DialogFooter className="flex-wrap gap-2">
            {mode === 'edit' && list && !confirmDelete && (
              <Button type="button" variant="destructive" className="mr-auto" disabled={busy} onClick={() => setConfirmDelete(true)} data-testid="list-dialog-delete">
                {t('deleteList')}
              </Button>
            )}
            <DialogClose render={<Button type="button" variant="outline" disabled={busy}>{common('cancel')}</Button>} />
            <Button type="submit" loading={create.isPending || update.isPending} disabled={busy || !name.trim()} data-testid="list-dialog-save">
              {t('save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type TimeblockPromptState =
  | {
      todo: TodoSummary;
      dueOn: string;
      dueTime: string;
      durationMinutes: number;
    }
  | {
      todo: null;
      title: string;
      dueOn: string;
      dueTime: string;
      durationMinutes: number;
    };

function TimeblockDialog({
  state,
  pending,
  error,
  onChange,
  onClose,
  onSave,
  onCreateFocusBlock,
  onClear,
}: {
  state: TimeblockPromptState | null;
  pending: boolean;
  error: unknown;
  onChange: (patch: Partial<{ dueOn: string; dueTime: string; durationMinutes: number }>) => void;
  onClose: () => void;
  onSave: (v: { todoId: string; revision: number; dueOn: string; dueTime: string; durationMinutes: number }) => void;
  onCreateFocusBlock: (v: { title: string; dueOn: string; dueTime: string; durationMinutes: number }) => void;
  onClear: (v: { todoId: string; revision: number; title: string }) => void;
}) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  if (!state) return null;
  const canSave = state.dueOn !== '' && /^([01]\d|2[0-3]):[0-5]\d$/.test(state.dueTime) && !pending;
  const existingTodo = state.todo;
  const isTimeblocked = existingTodo !== null && existingTodo.dueTime !== null && existingTodo.durationMinutes !== null;
  const dialogTitle = existingTodo ? t('timeblock.title') : t('calendar.scheduleFocusBlockTitle');
  const dialogDescription = existingTodo ? existingTodo.title : state.title;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent closeLabel={common('close')} className="max-w-md" data-testid="timeblock-dialog">
        <DialogHeader>
          <DialogTitle>{dialogTitle}</DialogTitle>
          <DialogDescription className="truncate">{dialogDescription}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSave) return;
            if (existingTodo) {
              onSave({
                todoId: existingTodo.id,
                revision: existingTodo.revision,
                dueOn: state.dueOn,
                dueTime: state.dueTime,
                durationMinutes: state.durationMinutes,
              });
            } else {
              onCreateFocusBlock({
                title: state.title,
                dueOn: state.dueOn,
                dueTime: state.dueTime,
                durationMinutes: state.durationMinutes,
              });
            }
          }}
          className="space-y-4"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('timeblock.dateLabel')}</span>
              <DateInput
                value={state.dueOn}
                onChange={(dueOn) => onChange({ dueOn })}
                className="mt-1"
                inputClassName="max-md:min-h-11"
                aria-label={t('timeblock.dateLabel')}
              />
            </label>
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('timeblock.startTimeLabel')}</span>
              <TimeInput
                value={state.dueTime}
                onChange={(dueTime) => onChange({ dueTime })}
                className="mt-1"
                inputClassName="max-md:min-h-11"
                aria-label={t('timeblock.startTimeLabel')}
              />
            </label>
          </div>
          <div className="space-y-1.5 text-xs">
            <span className="block text-subtle-foreground">{t('timeblock.durationLabel')}</span>
            <div className="flex flex-wrap gap-2" role="group" aria-label={t('timeblock.durationLabel')}>
              {TODO_DURATION_PRESETS.map((minutes) => (
                <Button
                  key={minutes}
                  type="button"
                  size="sm"
                  variant={state.durationMinutes === minutes ? 'default' : 'outline'}
                  aria-pressed={state.durationMinutes === minutes}
                  disabled={pending}
                  onClick={() => onChange({ durationMinutes: minutes })}
                  data-testid={`timeblock-preset-${minutes}`}
                  className="max-md:min-h-11"
                >
                  {t('timeblock.presetMinutes', { minutes })}
                </Button>
              ))}
            </div>
          </div>
          {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
          <DialogFooter className="flex-wrap gap-2">
            {isTimeblocked && existingTodo && (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                className="mr-auto max-md:min-h-11"
                data-testid="timeblock-clear-btn"
                onClick={() => onClear({ todoId: existingTodo.id, revision: existingTodo.revision, title: existingTodo.title })}
              >
                {t('timeblock.clear')}
              </Button>
            )}
            <DialogClose render={<Button type="button" variant="outline" className="max-md:min-h-11" disabled={pending}>{common('cancel')}</Button>} />
            <Button type="submit" loading={pending} disabled={!canSave} className="max-md:min-h-11" data-testid="timeblock-save-btn">
              {t('timeblock.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function collectTodosForImportPreview(
  openTodos: ReadonlyArray<Pick<TodoSummary, 'id' | 'title' | 'listId'>>,
  doneTodos: ReadonlyArray<Pick<TodoSummary, 'id' | 'title' | 'listId'>>,
): Array<{ title: string; listId: string | null }> {
  const byId = new Map<string, { title: string; listId: string | null }>();
  for (const item of [...openTodos, ...doneTodos]) {
    if (!byId.has(item.id)) {
      byId.set(item.id, { title: item.title, listId: item.listId ?? null });
    }
  }
  return [...byId.values()];
}

export function MyWorkPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const f = useFormat();
  useScreenTitle(t('title'));
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const viewerTz = browserTimeZone();
  const [dayTick, setDayTick] = useState(0);
  useEffect(() => {
    // Re-evaluate local today every minute so day buckets and action labels advance across midnight.
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return;
    const timer = window.setInterval(() => setDayTick((n) => n + 1), 60_000);
    return () => {
      if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
        window.clearInterval(timer);
      }
    };
  }, []);
  const today = useMemo(() => zonedDate(viewerTz, Date.now()), [viewerTz, dayTick]);
  const tomorrow = addTodoLocalDays(today, 1);
  const thisWeekend = thisWeekendFrom(today);
  const nextMon = nextMondayFrom(today);
  const freshTomorrow = () => addTodoLocalDays(zonedDate(viewerTz, Date.now()), 1);
  const [layoutMode, setLayoutMode] = useMyWorkLayoutMode();
  const [splitCalendarOpen, setSplitCalendarOpen] = useMyWorkSplitCalendar();
  const initialNav = useMemo<MyWorkNavSelection | null>(() => peekPendingMyWorkNav() ?? parseMyWorkSearch(undefined), []);
  const initialCalendarSearch = useMemo(() => parseMyWorkCalendarSearch(undefined), []);
  const [view, setView] = useState<MyWorkTab>(() => {
    if (initialCalendarSearch.openCalendar) return 'calendar';
    return initialNav?.bucket === 'upcoming' ? 'upcoming' : 'open';
  });
  const [horizon, setHorizon] = useState<UpcomingHorizon>(7);
  const [listFilter, setListFilter] = useState<'all' | 'inbox' | string>(() => {
    if (initialNav?.bucket === 'inbox') return 'inbox';
    if (initialNav?.bucket === 'list' && initialNav.listId) return initialNav.listId;
    return 'all';
  });
  const [selectedDayFilter, setSelectedDayFilter] = useState<string | null>(() => (initialNav?.bucket === 'today' ? today : null));
  const [weekAnchor, setWeekAnchor] = useState<string>(() => today);
  const [splitRailAnchor, setSplitRailAnchor] = useState<string | null>(null);
  const [inlineAddDay, setInlineAddDay] = useState<string | null>(null);
  const [inlineDeadlineId, setInlineDeadlineId] = useState<string | null>(null);
  const [inlineDueId, setInlineDueId] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<TodoPriority | null>(null);
  const [displayPrefs, setDisplayPrefs] = useState<MyWorkDisplayPrefs>(() => readMyWorkDisplayPrefs(slug));
  useEffect(() => {
    setDisplayPrefs(readMyWorkDisplayPrefs(slug));
  }, [slug]);
  const updateDisplayPrefs = (next: MyWorkDisplayPrefs) => {
    setDisplayPrefs(next);
    writeMyWorkDisplayPrefs(slug, next);
  };
  const resetDisplayPrefs = () => {
    updateDisplayPrefs(DEFAULT_MY_WORK_DISPLAY_PREFS);
    setLayoutMode('table');
    setSplitCalendarOpen(false);
  };
  const sortMode: TodoListSort = displayPrefs.sortBy === 'priority' ? 'priority' : 'manual';
  const [projectFilter, setProjectFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeSmartFilter, setActiveSmartFilter] = useState<ActiveSmartFilter>(null);
  const [smartFilterDialog, setSmartFilterDialog] = useState<
    | { mode: 'create'; filter: null; initialCriteria: TodoFilterCriteria }
    | { mode: 'edit'; filter: TodoFilterSummary }
    | null
  >(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [pendingOpenOptimisticId, setPendingOpenOptimisticId] = useState<string | null>(null);
  const pendingCompleteOptimisticRef = useRef<Map<string, PendingOptimisticComplete>>(new Map());
  const [listDialog, setListDialog] = useState<{ mode: 'create'; list: null } | { mode: 'edit'; list: TodoListSummary } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [feedDialogOpen, setFeedDialogOpen] = useState(false);
  const [displayOpen, setDisplayOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [prevFocusSlug, setPrevFocusSlug] = useState(slug);
  const [focusSession, setFocusSession] = useState<MyWorkFocusSession | null>(null);
  const [focusOverlayOpen, setFocusOverlayOpen] = useState(false);
  const [focusNowMs, setFocusNowMs] = useState<number>(() => Date.now());
  const [preferredFocusMinutes, setPreferredFocusMinutes] = useState<number>(25);
  const [focusSyncPending, setFocusSyncPending] = useState(false);
  const focusSessionRef = useRef<MyWorkFocusSession | null>(null);
  const focusSyncBusyRef = useRef(false);
  const focusSyncCountRef = useRef(0);
  const focusPendingStopRef = useRef<Promise<void> | null>(null);
  const focusSlugRef = useRef(slug);
  if (slug !== prevFocusSlug) {
    setPrevFocusSlug(slug);
    setSelected(null);
    setEditing(null);
    setPendingOpenOptimisticId(null);
    setFocusSession(null);
    setFocusOverlayOpen(false);
    setFocusSyncPending(false);
    setPreferredFocusMinutes(25);
    setActiveSmartFilter(null);
    setSmartFilterDialog(null);
  }
  useEffect(() => {
    focusSessionRef.current = focusSession;
  }, [focusSession]);
  useEffect(() => {
    focusSlugRef.current = slug;
    focusSyncCountRef.current = 0;
    const restored = readFocusSession(slug);
    focusSessionRef.current = restored;
    setFocusSession(restored);
    setFocusNowMs(Date.now());
    setPreferredFocusMinutes(
      restored && restored.mode === 'focus'
        ? Math.min(FOCUS_CUSTOM_MAX_MINUTES, Math.max(FOCUS_CUSTOM_MIN_MINUTES, Math.round(restored.durationSeconds / 60)))
        : 25,
    );
  }, [slug]);
  const shortcutsOpenRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    shortcutsOpenRef.current = shortcutsOpen;
  }, [shortcutsOpen]);
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const writer = role !== undefined && role !== 'viewer';
  const [draggedTodoId, setDraggedTodoId] = useState<string | null>(null);
  const draggedTodoIdRef = useRef<string | null>(null);
  const [dropDay, setDropDay] = useState<string | null>(null);
  const [reorderDropTarget, setReorderDropTarget] = useState<{ todoId: string; place: 'before' | 'after' } | null>(null);
  const [reschedulePrompt, setReschedulePrompt] = useState<ReschedulePromptState | null>(null);
  const [timeblockPrompt, setTimeblockPrompt] = useState<TimeblockPromptState | null>(null);
  const [calendarMode, setCalendarMode] = useState<MyWorkCalendarMode>('day');
  const [calendarAnchor, setCalendarAnchor] = useState<string>(() => initialCalendarSearch.day ?? today);
  const [vyOpen, setVyOpen] = useState(false);
  const [shutdownOpen, setShutdownOpen] = useState(false);
  const vyTriggerRef = useRef<HTMLButtonElement>(null);
  const quickAdd = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const live = useStreamLive();
  // Read again every minute while the stream is down, and every few minutes anyway: the groups move with the clock
  // (midnight, a due time passing), which sends no hint. The open view also brings the tasks of my positions.
  const refetchInterval = pollEvery(live, 60_000, SAFETY_POLL_MS);
  const listsQuery = useQuery({ ...orpc.notes.todos.lists.list.queryOptions({ input: {} }), refetchInterval });
  const personalLists = listsQuery.data?.lists ?? [];
  const smartFiltersQuery = useQuery({ ...orpc.notes.todos.filters.list.queryOptions({ input: {} }), refetchInterval });
  const savedSmartFilters = smartFiltersQuery.data?.filters ?? [];
  const activeList = listFilter !== 'all' && listFilter !== 'inbox' ? personalLists.find((l) => l.id === listFilter) : undefined;
  const effectiveListFilter = listFilter === 'all' || listFilter === 'inbox' || activeList ? listFilter : 'all';
  const listById = useMemo(() => new Map(personalLists.map((l) => [l.id, l])), [personalLists]);
  const listNamesById = useMemo(() => new Map(personalLists.map((l) => [l.id, l.name])), [personalLists]);

  const needsWork = view === 'open' || view === 'upcoming' || view === 'calendar';
  const myWorkInput = useMemo(
    () => ({
      timeZone: viewerTz,
      ...(effectiveListFilter !== 'all' ? { listId: effectiveListFilter } : {}),
      ...(tagFilter ? { tag: tagFilter } : {}),
      ...(priorityFilter !== null ? { priority: priorityFilter } : {}),
      ...(sortMode === 'priority' ? { sort: 'priority' as const } : {}),
    }),
    [viewerTz, effectiveListFilter, tagFilter, priorityFilter, sortMode],
  );
  const listView: TodoListView = view === 'done' || view === 'trash' ? view : 'open';
  const closedInput = useMemo(
    () => ({
      view: listView,
      limit: LIST_LIMIT,
      ...(effectiveListFilter !== 'all' ? { listId: effectiveListFilter } : {}),
      ...(tagFilter ? { tag: tagFilter } : {}),
      ...(priorityFilter !== null ? { priority: priorityFilter } : {}),
    }),
    [listView, effectiveListFilter, tagFilter, priorityFilter],
  );
  const readLiveOrg = (): string | null | undefined => readLiveOrgSlug(getCurrentOrg);
  const keepOrgPreviousData = createOrgScopedKeepPreviousData(queryClient, slug, readLiveOrg);
  const liveOrgNow = readLiveOrg();
  const sameLiveOrg = liveOrgNow === undefined || liveOrgNow === slug;
  const work = useQuery({
    ...orpc.notes.todos.myWork.queryOptions({ input: myWorkInput }),
    refetchInterval,
    enabled: needsWork,
    placeholderData: keepOrgPreviousData,
  });
  const hasTodoFilters = effectiveListFilter !== 'all' || tagFilter !== '' || priorityFilter !== null;
  const streakDoneQuery = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'done', limit: 100 } }),
    enabled: view !== 'trash' && !(view === 'done' && !hasTodoFilters),
    staleTime: 60_000,
    refetchInterval,
  });
  const closed = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: closedInput }),
    refetchInterval,
    enabled: view === 'done' || view === 'trash',
    placeholderData: (prev, prevQuery) =>
      keepOrgPreviousData(prev, prevQuery) ??
      (view === 'done' && !hasTodoFilters && sameLiveOrg ? streakDoneQuery.data : undefined),
  });
  const streakDoneItems = view === 'done' && !hasTodoFilters ? (closed.data ?? []) : (streakDoneQuery.data ?? []);
  const weeklyStreak = useMemo(() => computeWeeklyStreak(streakDoneItems, today, viewerTz), [streakDoneItems, today, viewerTz]);
  const activeSmartFilterCriteria = useMemo(() => {
    if (!activeSmartFilter) return null;
    if (activeSmartFilter.kind === 'builtin') {
      return BUILTIN_SMART_FILTERS.find((preset) => preset.id === activeSmartFilter.id)?.criteria ?? null;
    }
    return savedSmartFilters.find((item) => item.id === activeSmartFilter.id)?.criteria ?? null;
  }, [activeSmartFilter, savedSmartFilters]);
  // Preview-only duplicate estimates capped at the notes.todos.list schema max (500); server import_todoist validates all rows under lock.
  const importOpenTodos = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'open', limit: 500 } }),
    enabled: writer && importOpen && (!needsWork || hasTodoFilters),
  });
  const importDoneTodos = useQuery({
    ...orpc.notes.todos.list.queryOptions({ input: { view: 'done', limit: 500 } }),
    enabled: writer && importOpen && !(view === 'done' && !hasTodoFilters),
  });
  const existingTodosForImport = useMemo(() => {
    const openItems = !hasTodoFilters && needsWork ? (work.data?.todos ?? []) : (importOpenTodos.data ?? []);
    const doneItems = view === 'done' && !hasTodoFilters ? (closed.data ?? []) : (importDoneTodos.data ?? []);
    return collectTodosForImportPreview(openItems, doneItems);
  }, [hasTodoFilters, needsWork, work.data?.todos, importOpenTodos.data, view, closed.data, importDoneTodos.data]);
  const list = needsWork ? work : closed;
  const chart = useQuery({ ...orpc.chart.get.queryOptions(), enabled: (work.data?.tasks.length ?? 0) > 0 });
  const todos = useMemo(() => (needsWork ? (work.data?.todos ?? []) : (closed.data ?? [])), [needsWork, work.data, closed.data]);
  const tasks = useMemo(() => (needsWork && effectiveListFilter === 'all' ? (work.data?.tasks ?? []) : []), [needsWork, effectiveListFilter, work.data]);
  const projectsActive = projectsInstalled() && work.data?.projectsAvailable !== false;
  const projectOptions = useMemo(() => (projectsActive ? myWorkProjects(tasks) : []), [projectsActive, tasks]);
  const effectiveProjectFilter =
    projectsActive && projectOptions.length > 0 && (projectFilter === 'none' || projectOptions.some((p) => p.id === projectFilter)) ? projectFilter : '';
  const filtered = useMemo(() => {
    const base = needsWork ? filterMyWork(todos, tasks, effectiveProjectFilter) : { todos, tasks };
    const afterSearch = !searchQuery.trim()
      ? base
      : {
          todos: base.todos.filter((item) =>
            matchesMyWorkSearchQuery(
              {
                title: item.title,
                tags: item.tags,
                listName: item.listId ? (listById.get(item.listId)?.name ?? null) : null,
              },
              searchQuery,
            ),
          ),
          tasks: base.tasks.filter((task) =>
            matchesMyWorkSearchQuery(
              {
                title: taskTitleText(task),
                projectName: task.project?.name ?? null,
              },
              searchQuery,
            ),
          ),
        };
    if (!needsWork || !activeSmartFilterCriteria) return afterSearch;
    return applySmartFilterCriteria(afterSearch.todos, afterSearch.tasks, activeSmartFilterCriteria, {
      today,
      timeZone: viewerTz,
      listNamesById,
    });
  }, [needsWork, todos, tasks, effectiveProjectFilter, searchQuery, listById, activeSmartFilterCriteria, today, viewerTz, listNamesById]);
  const groups = useMemo<MyWorkDisplayGroup[]>(
    () =>
      view === 'open' && !activeList
        ? buildMyWorkGroups({
            todos: filtered.todos,
            tasks: filtered.tasks,
            lists: personalLists,
            groupBy: displayPrefs.groupBy,
            sortBy: displayPrefs.sortBy,
            showTeamTasks: displayPrefs.showTeamTasks,
            showEmptyGroups: displayPrefs.showEmptyGroups,
            locale,
            viewerTimeZone: viewerTz,
          })
        : [],
    [
      view,
      activeList,
      filtered.todos,
      filtered.tasks,
      personalLists,
      displayPrefs.groupBy,
      displayPrefs.sortBy,
      displayPrefs.showTeamTasks,
      displayPrefs.showEmptyGroups,
      locale,
      viewerTz,
    ],
  );
  const sectionGroups = useMemo(
    () =>
      view === 'open' && activeList
        ? groupTodosBySection(filtered.todos, activeList.sections).map((sec) => ({
            ...sec,
            items: sortMyWorkTodos(sec.items, displayPrefs.sortBy, locale),
          }))
        : [],
    [view, activeList, filtered.todos, displayPrefs.sortBy, locale],
  );
  const upcoming = useMemo(
    () => (view === 'upcoming' ? groupUpcomingAgenda(filtered.todos, filtered.tasks, today, horizon, viewerTz) : null),
    [view, filtered.todos, filtered.tasks, today, horizon, viewerTz],
  );
  const splitRailDay = splitRailAnchor ?? selectedDayFilter ?? weekAnchor;
  const calendarRange = useMemo(
    () => calendarDayRange(view === 'calendar' ? calendarAnchor : splitRailDay, view === 'calendar' ? calendarMode : 'day', viewerTz),
    [view, calendarAnchor, splitRailDay, calendarMode, viewerTz],
  );
  const needsCalendarData = view === 'calendar' || (splitCalendarOpen && needsWork);
  const calendarQuery = useQuery({
    ...orpc.calendar.get.queryOptions({ input: { from: calendarRange.from, to: calendarRange.to } }),
    enabled: needsCalendarData,
    refetchInterval,
    placeholderData: keepOrgPreviousData,
  });
  const isListTransitioning = list.isPlaceholderData || (needsCalendarData && calendarQuery.isPlaceholderData);
  const openTodoEditor = (todoId: string) => {
    setSelected(todoId);
    if (view === 'trash' || isListTransitioning) return;
    if (isOptimisticTodoId(todoId)) {
      setPendingOpenOptimisticId(todoId);
      return;
    }
    setPendingOpenOptimisticId(null);
    setEditing(todoId);
  };
  useEffect(() => {
    if (!pendingOpenOptimisticId) return;
    const realId = getReconciledTodoId(queryClient, pendingOpenOptimisticId);
    if (realId) {
      setPendingOpenOptimisticId(null);
      setSelected((cur) => (cur === pendingOpenOptimisticId ? realId : cur));
      if (view !== 'trash' && !isListTransitioning) {
        setEditing(realId);
      }
      return;
    }
    if (!todos.some((item) => item.id === pendingOpenOptimisticId)) {
      setPendingOpenOptimisticId(null);
    }
  }, [pendingOpenOptimisticId, todos, view, isListTransitioning]);
  const calendarConnectionsQuery = useQuery({
    ...orpc.calendar.connections.queryOptions(),
    enabled: needsCalendarData,
    staleTime: 60_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });
  const todoFeedQuery = useQuery({
    ...orpc.notes.todos.feed.get.queryOptions({ input: {} }),
    enabled: needsCalendarData && writer,
    staleTime: 60_000,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });
  const externalConnections = calendarConnectionsQuery.data ?? [];
  const personalTodoFeed = writer ? (todoFeedQuery.data ?? null) : null;
  const syncStatusLoading =
    calendarConnectionsQuery.isPending || (writer && todoFeedQuery.isPending);
  const [creatingMeetingPrepId, setCreatingMeetingPrepId] = useState<string | null>(null);
  const meetingPrepMutation = useMutation({
    mutationFn: async (item: MyWorkCalendarItem) => {
      setCreatingMeetingPrepId(item.id);
      const meetingTitle = item.meeting?.title ?? item.title ?? t('calendar.meetingLabel');
      const startAt = item.meeting?.startsAt ?? null;
      let existingNotes: readonly NoteSummary[] = [];
      try {
        existingNotes = await queryClient.fetchQuery({
          ...orpc.notes.list.queryOptions({ input: { view: 'mine', limit: 200 } }),
          staleTime: 10_000,
        });
      } catch {
        existingNotes = [];
      }
      const existing = findExistingMeetingPrepNote(existingNotes, meetingTitle);
      if (existing) {
        return { noteId: existing.id, created: false };
      }
      const draft = buildMeetingPrepNoteDraft({ title: meetingTitle, startAt }, locale);
      const written = await clientForOrg(slug).notes.create({
        title: draft.title,
        body: draft.body,
        tags: [locale === 'en' ? 'meeting' : 'hop'],
        visibility: 'private',
      });
      return { noteId: written.noteId, created: true };
    },
    onSuccess: (result) => {
      if (result.created) {
        void refreshNotes();
        toast(t('calendar.meetingPrepCreatedToast'), 'success');
      }
      void navigate({
        to: '/$slug/notes',
        params: { slug },
        search: { list: 'mine', bucket: 'meetings', note: result.noteId },
      });
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
    onSettled: () => {
      setCreatingMeetingPrepId(null);
    },
  });
  const meetingsOn = meetingsInstalled();
  const agendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: needsCalendarData && meetingsOn,
    retry: (count, error) => !isModuleOff(error) && count < 1,
    staleTime: 60_000,
  });
  const agendaEvents = useMemo(
    () => (agendaQuery.data && !isModuleOff(agendaQuery.error) ? agendaQuery.data.events : []),
    [agendaQuery.data, agendaQuery.error],
  );
  const calendarItemsByDay = useMemo(
    () =>
      needsCalendarData
        ? mergeMyWorkCalendarItems({
            days: calendarRange.days,
            timeZone: viewerTz,
            todos: filtered.todos,
            tasks: filtered.tasks,
            events: calendarQuery.data?.events ?? [],
            agendaEvents,
          })
        : ({} as Record<string, MyWorkCalendarItem[]>),
    [needsCalendarData, calendarRange.days, viewerTz, filtered.todos, filtered.tasks, calendarQuery.data?.events, agendaEvents],
  );
  const dayStripCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const item of filtered.todos) {
      if (item.status === 'open' && item.dueOn) {
        counts[item.dueOn] = (counts[item.dueOn] ?? 0) + 1;
      }
    }
    for (const task of filtered.tasks) {
      const day = localDueDayOfTask(task, viewerTz);
      if (day) {
        counts[day] = (counts[day] ?? 0) + 1;
      }
    }
    return counts;
  }, [filtered.todos, filtered.tasks, viewerTz]);
  const visibleSectionGroups = useMemo(() => {
    if (view !== 'open' || !activeList) return [];
    if (!selectedDayFilter) return sectionGroups;
    return sectionGroups.map((sec) => ({
      ...sec,
      items: sec.items.filter(
        (item) =>
          item.dueOn === selectedDayFilter ||
          (selectedDayFilter === today && (item.group === 'today' || item.group === 'overdue')),
      ),
    }));
  }, [view, activeList, selectedDayFilter, sectionGroups, today]);
  const visibleGroups = useMemo(() => {
    if (view !== 'open' || activeList) return [];
    if (!selectedDayFilter) return groups;
    return groups
      .map((g) => ({
        ...g,
        items: g.items.filter(
          (item) =>
            item.dueOn === selectedDayFilter ||
            (selectedDayFilter === today && (item.group === 'today' || item.group === 'overdue')),
        ),
        tasks: g.tasks.filter(
          (task) =>
            localDueDayOfTask(task, viewerTz) === selectedDayFilter ||
            (selectedDayFilter === today && (task.group === 'today' || task.group === 'overdue')),
        ),
      }))
      .filter((g) => g.items.length > 0 || g.tasks.length > 0);
  }, [view, activeList, selectedDayFilter, groups, today, viewerTz]);
  const unscheduledTodos = useMemo(
    () =>
      needsCalendarData
        ? filtered.todos.filter(
            (item) =>
              item.status === 'open'
              && item.deletedAt === null
              && (item.dueTime === null || item.durationMinutes === null || item.calendarEventId === null),
          )
        : [],
    [needsCalendarData, filtered.todos],
  );
  const quickMoveDays = useMemo(() => {
    if (!upcoming) return [];
    const base = upcoming.days.slice(0, 14).map((d) => d.date);
    if (!base.includes(nextMon)) base.push(nextMon);
    return base.sort();
  }, [upcoming, nextMon]);
  const tagChips = useMemo(() => {
    const counts = tagCounts(todos);
    if (tagFilter && !counts.some((c) => c.tag === tagFilter)) {
      return [{ tag: tagFilter, count: todos.length }, ...counts];
    }
    return counts;
  }, [todos, tagFilter]);
  // The order J and K walk: as the screen shows the rows, skipping collapsed groups.
  const order = useMemo(() => {
    if (view === 'open') {
      return activeList
        ? visibleSectionGroups.flatMap((s) => s.items.map((i) => i.id))
        : visibleGroups.flatMap((g) =>
            collapsedGroups[g.id] === true
              ? []
              : [...g.items.map((i) => i.id), ...g.tasks.map((task) => task.id)],
          );
    }
    if (view === 'upcoming' && upcoming) return [...upcoming.overdueTodos, ...upcoming.days.flatMap((d) => d.todos)].map((i) => i.id);
    if (view === 'calendar') {
      const scheduledIds = calendarRange.days.flatMap((d) =>
        (calendarItemsByDay[d] ?? []).map((item) => item.todo?.id).filter((id): id is string => Boolean(id)),
      );
      return [...new Set([...scheduledIds, ...unscheduledTodos.map((i) => i.id)])];
    }
    return filtered.todos.map((i) => i.id);
  }, [view, activeList, visibleSectionGroups, visibleGroups, collapsedGroups, upcoming, calendarRange.days, calendarItemsByDay, unscheduledTodos, filtered.todos]);
  const resolvedSelected =
    selected && isOptimisticTodoId(selected)
      ? (getReconciledTodoId(queryClient, selected) ?? selected)
      : selected;
  const visibleSelected = resolvedSelected && order.includes(resolvedSelected) ? resolvedSelected : null;

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const isSameOrgSession = (originEpoch: number, originSlug: string): boolean => {
    if (getCacheEpoch(queryClient) !== originEpoch) return false;
    if (!isSameOrgContext(originSlug, activeSlugRef)) return false;
    const sharedOrg = getCurrentOrg();
    if (sharedOrg !== null && sharedOrg !== originSlug) return false;
    return activeSlugRef.current === originSlug;
  };
  const quickUpdatePreFullRef = useRef<WeakMap<object, Todo>>(new WeakMap());
  const callMetaByVarRef = useRef<
    WeakMap<object, { originSlug: string; wasDirty?: boolean; completeRpcQueued?: boolean; onCompleteRpcQueued?: () => void }>
  >(new WeakMap());
  const todoRpcChainRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const todoCacheKeys = useMemo(
    () => ({
      myWorkKey: orpc.notes.todos.myWork.key(),
      listKey: orpc.notes.todos.list.key(),
      calendarGetKey: orpc.calendar.get.key(),
      getKey: (todoId: string) => orpc.notes.todos.get.queryOptions({ input: { todoId } }).queryKey,
    }),
    [],
  );

  const act = useMutation({
    // A completion carries the to-do's title and schedule as shown when asked for: by the answer, the list may move on.
    mutationFn: (
      v:
        | { what: 'complete'; todoId: string; title: string; dueOn: string | null; timeZone: string; recurrence: TodoRecurrence | null }
        | { what: 'reopen' | 'restore'; todoId: string }
        | { what: 'reorder'; todoId: string; place: 'before' | 'after'; anchorId: string },
    ) => {
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      if (v.what === 'reorder') {
        return runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, [v.todoId, v.anchorId], () =>
          originClient.notes.todos.reorder({ todoId: v.todoId, place: v.place, anchorId: v.anchorId }),
        );
      }
      const rpcPromise = runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, [v.todoId], () => {
        switch (v.what) {
          case 'complete':
            return originClient.notes.todos.complete({ todoId: v.todoId });
          case 'reopen':
            return originClient.notes.todos.reopen({ todoId: v.todoId });
          case 'restore':
            return originClient.notes.todos.restore({ todoId: v.todoId });
        }
      });
      if (meta) {
        meta.completeRpcQueued = true;
        meta.onCompleteRpcQueued?.();
      }
      return rpcPromise;
    },
    onMutate: async (v) => {
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug });
      const originEpoch = getCacheEpoch(queryClient);
      const dirtyIds = v.what === 'reorder' ? [v.todoId, v.anchorId] : [v.todoId];
      const now = new Date();
      let capturedTodo: TodoSummary | null = null;
      let capturedCalendarEventIds: string[] | null = null;
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        dirtyTodoIds: dirtyIds,
        apply: () => {
          if (v.what === 'complete') {
            capturedTodo ??= findTodoInCaches(queryClient, todoCacheKeys, v.todoId);
            capturedCalendarEventIds ??= collectTodoCalendarEventIds(queryClient, todoCacheKeys, v.todoId);
            applyOptimisticTodoComplete(queryClient, todoCacheKeys, v.todoId, now, capturedCalendarEventIds);
          } else if (v.what === 'reopen') {
            applyOptimisticTodoReopen(queryClient, todoCacheKeys, v.todoId, now);
          } else if (v.what === 'restore') {
            applyOptimisticTodoRestore(queryClient, todoCacheKeys, v.todoId, now);
          } else if (v.what === 'reorder') {
            applyOptimisticTodoReorder(queryClient, todoCacheKeys, v);
          }
        },
      });

      let toastId: number | undefined;
      let resolveComplete: ((res: TodoCompleteResult | null) => void) | undefined;

      if (handle && v.what === 'complete') {
        const completeMeta = callMetaByVarRef.current.get(v);
        const { promise: completeOutcome, resolve } = Promise.withResolvers<TodoCompleteResult | null>();
        resolveComplete = resolve;
        const nextDue = v.recurrence
          ? nextTodoOccurrenceDate(v.recurrence, v.dueOn ?? zonedDate(v.timeZone, Date.now()))
          : null;
        const doneLabel = nextDue
          ? t('recurrence.completedNextToast', { title: v.title, due: f.date(nextDue) })
          : t('completedToast', { title: v.title });
        const undoSlug = originSlug;
        toastId = toastWithUndo(
          doneLabel,
          t('undoneToast', { title: v.title }),
          async () => {
            // Reserve the serialized RPC queue slot synchronously on click before enqueueTodoTx or completeOutcome awaits.
            const enqueueReopenRpc = () =>
              runSerializedTodoBatchRpc(todoRpcChainRef.current, undoSlug, [v.todoId], async () => {
                const completed = await completeOutcome;
                if (!completed) return false;
                await clientForOrg(undoSlug).notes.todos.reopen({
                  todoId: v.todoId,
                  ...(completed.nextTodoId ? { undoNextTodoId: completed.nextTodoId } : {}),
                });
                return true;
              });
            let reopenPromise: Promise<boolean>;
            if (!completeMeta || completeMeta.completeRpcQueued) {
              reopenPromise = enqueueReopenRpc();
            } else {
              reopenPromise = new Promise<boolean>((resolve, reject) => {
                completeMeta.onCompleteRpcQueued = () => {
                  enqueueReopenRpc().then(resolve, reject);
                };
              });
            }
            void reopenPromise.catch(() => undefined);

            let undoHandle: TodoTxHandle | null | undefined;
            try {
              if (isSameOrgSession(originEpoch, undoSlug)) {
                const undoNow = new Date();
                undoHandle = await enqueueTodoTx(queryClient, todoCacheKeys, {
                  dirtyTodoIds: [v.todoId],
                  apply: () => applyOptimisticTodoReopen(queryClient, todoCacheKeys, v.todoId, undoNow, capturedTodo),
                });
              }
              const didReopen = await reopenPromise;
              if (!didReopen && isSameOrgSession(originEpoch, undoSlug)) {
                rollbackTodoTx(queryClient, undoHandle);
              }
              return didReopen;
            } catch (undoError) {
              if (isSameOrgSession(originEpoch, undoSlug)) rollbackTodoTx(queryClient, undoHandle);
              throw undoError;
            } finally {
              settleTodoTx(queryClient, undoHandle, () => {
                if (isSameOrgSession(originEpoch, undoSlug)) refresh();
              });
            }
          },
          { undo: common('undo'), failed: (reason) => common('undoFailed', { reason }) },
        );
      }

      return { originEpoch, originSlug, handle, toastId, resolveComplete };
    },
    // Completing (the box or the X key) moves the to-do to Done and spawns the next occurrence when recurring.
    onSuccess: (result, v, ctx) => {
      if (v.what === 'complete') {
        ctx?.resolveComplete?.(result as TodoCompleteResult);
      }
    },
    onError: (err, _v, ctx) => {
      ctx?.resolveComplete?.(null);
      if (ctx?.toastId !== undefined) dismissToast(ctx.toastId);
      rollbackTodoTx(queryClient, ctx?.handle);
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      settleTodoTx(queryClient, ctx?.handle, refresh);
    },
  });

  const actMutateRef = useRef(act.mutate);
  const isSameOrgSessionRef = useRef(isSameOrgSession);
  useIsomorphicLayoutEffect(() => {
    actMutateRef.current = act.mutate;
    isSameOrgSessionRef.current = isSameOrgSession;
  });

  // Drop any queued optimistic completions when switching orgs.
  useEffect(() => {
    pendingCompleteOptimisticRef.current.clear();
  }, [slug]);

  // Keep keyboard selection and queued X completions intact when an optimistic Quick Add swaps to its server ID (#11373).
  useEffect(() => {
    const unsubscribe = subscribeReconciledTodoIds(queryClient, (tempId, realId) => {
      setSelected((cur) => (cur === tempId ? realId : cur));
      const pending = pendingCompleteOptimisticRef.current.get(tempId);
      if (!pending) return;
      pendingCompleteOptimisticRef.current.delete(tempId);
      if (!isSameOrgSessionRef.current(pending.originEpoch, pending.originSlug)) return;
      const liveTodo = findTodoInCaches(queryClient, todoCacheKeys, realId);
      if (liveTodo && liveTodo.status !== 'open') return;
      actMutateRef.current({
        what: 'complete',
        todoId: realId,
        title: liveTodo ? liveTodo.title : pending.title,
        dueOn: liveTodo ? liveTodo.dueOn : pending.dueOn,
        timeZone: liveTodo ? liveTodo.timeZone : pending.timeZone,
        recurrence: liveTodo ? liveTodo.recurrence : pending.recurrence,
      });
    });
    return () => {
      unsubscribe();
      pendingCompleteOptimisticRef.current.clear();
    };
  }, [todoCacheKeys]);

  // Migrate selected state and flush or prune pending optimistic completions after cache updates/rollbacks.
  useEffect(() => {
    if (selected && isOptimisticTodoId(selected)) {
      const realId = getReconciledTodoId(queryClient, selected);
      if (realId) {
        setSelected((cur) => (cur === selected ? realId : cur));
      }
    }
    if (pendingCompleteOptimisticRef.current.size === 0) return;
    for (const [tempId, pending] of Array.from(pendingCompleteOptimisticRef.current.entries())) {
      if (!isSameOrgSessionRef.current(pending.originEpoch, pending.originSlug)) {
        pendingCompleteOptimisticRef.current.delete(tempId);
        continue;
      }
      const realId = getReconciledTodoId(queryClient, tempId);
      if (realId) {
        pendingCompleteOptimisticRef.current.delete(tempId);
        const liveTodo = findTodoInCaches(queryClient, todoCacheKeys, realId);
        if (liveTodo && liveTodo.status !== 'open') continue;
        actMutateRef.current({
          what: 'complete',
          todoId: realId,
          title: liveTodo ? liveTodo.title : pending.title,
          dueOn: liveTodo ? liveTodo.dueOn : pending.dueOn,
          timeZone: liveTodo ? liveTodo.timeZone : pending.timeZone,
          recurrence: liveTodo ? liveTodo.recurrence : pending.recurrence,
        });
        continue;
      }
      if (!findTodoInCaches(queryClient, todoCacheKeys, tempId)) {
        pendingCompleteOptimisticRef.current.delete(tempId);
      }
    }
  }, [selected, todos, todoCacheKeys]);

  const reschedule = useMutation({
    mutationFn: (v: { todoIds: string[]; dueOn: string; bulk?: boolean }) => {
      const persistedIds = v.todoIds.filter((id) => !isOptimisticTodoId(id));
      if (persistedIds.length === 0) {
        callMetaByVarRef.current.delete(v);
        return Promise.resolve<string[]>([]);
      }
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      return runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, persistedIds, async () => {
        const updatedIds: string[] = [];
        for (const batch of chunkTodoIds(persistedIds)) {
          const res = await originClient.notes.todos.reschedule({ todoIds: batch, dueOn: v.dueOn });
          updatedIds.push(...res.todoIds);
        }
        return updatedIds;
      });
    },
    onMutate: async (v) => {
      const persistedIds = v.todoIds.filter((id) => !isOptimisticTodoId(id));
      if (persistedIds.length === 0) return undefined;
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug });
      const originEpoch = getCacheEpoch(queryClient);
      setReschedulePrompt(null);
      const now = new Date();
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        dirtyTodoIds: persistedIds,
        apply: () => applyOptimisticTodoReschedule(queryClient, todoCacheKeys, persistedIds, v.dueOn, now),
      });
      return { originEpoch, originSlug, handle };
    },
    onSuccess: (updatedIds, v, ctx) => {
      if (!ctx || !isSameOrgSession(ctx.originEpoch, ctx.originSlug)) return;
      const due = f.date(v.dueOn);
      toast(v.bulk ? t('reschedule.bulkMovedToast', { count: updatedIds.length, due }) : t('reschedule.movedToast', { due }), 'success');
    },
    onError: (err, _v, ctx) => {
      rollbackTodoTx(queryClient, ctx?.handle);
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      settleTodoTx(queryClient, ctx?.handle, refresh);
    },
  });

  const timeblockMutation = useMutation({
    mutationFn: (v: { todoId: string; revision: number; dueOn: string; dueTime: string; durationMinutes: number }) => {
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      return runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, [v.todoId], async () => {
        const sendTimeblock = (revision: number) =>
          originClient.notes.todos.timeblock({
            todoId: v.todoId,
            revision,
            dueOn: v.dueOn,
            dueTime: v.dueTime,
            durationMinutes: v.durationMinutes,
            timeZone: viewerTz,
          });
        if (!meta?.wasDirty) {
          try {
            return await sendTimeblock(v.revision);
          } catch (err) {
            if (!isTodoRevisionConflict(err)) throw err;
          }
        }
        const fresh = await originClient.notes.todos.get({ todoId: v.todoId });
        return sendTimeblock(fresh.revision);
      });
    },
    onMutate: async (v) => {
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug, wasDirty: isTodoOptimisticDirty(queryClient, v.todoId) });
      const originEpoch = getCacheEpoch(queryClient);
      setTimeblockPrompt(null);
      const now = new Date();
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        dirtyTodoIds: [v.todoId],
        apply: () => applyOptimisticTodoTimeblock(queryClient, todoCacheKeys, { ...v, viewerTz }, now),
      });
      return { originEpoch, originSlug, handle };
    },
    onSuccess: (_res, v, ctx) => {
      if (ctx && !isSameOrgSession(ctx.originEpoch, ctx.originSlug)) return;
      toast(t('timeblock.savedToast', { time: v.dueTime, minutes: v.durationMinutes }), 'success');
    },
    onError: (err, _v, ctx) => {
      rollbackTodoTx(queryClient, ctx?.handle);
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      settleTodoTx(queryClient, ctx?.handle, refresh);
    },
  });

  const untimeblockMutation = useMutation({
    mutationFn: (v: { todoId: string; revision: number; title: string }) => {
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      return runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, [v.todoId], async () => {
        const sendUntimeblock = (revision: number) =>
          originClient.notes.todos.untimeblock({ todoId: v.todoId, revision, clearDueTime: true });
        if (!meta?.wasDirty) {
          try {
            return await sendUntimeblock(v.revision);
          } catch (err) {
            if (!isTodoRevisionConflict(err)) throw err;
          }
        }
        const fresh = await originClient.notes.todos.get({ todoId: v.todoId });
        return sendUntimeblock(fresh.revision);
      });
    },
    onMutate: async (v) => {
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug, wasDirty: isTodoOptimisticDirty(queryClient, v.todoId) });
      const originEpoch = getCacheEpoch(queryClient);
      setTimeblockPrompt(null);
      const now = new Date();
      let capturedCalendarEventIds: string[] | null = null;
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        dirtyTodoIds: [v.todoId],
        apply: () => {
          capturedCalendarEventIds ??= collectTodoCalendarEventIds(queryClient, todoCacheKeys, v.todoId);
          applyOptimisticTodoUntimeblock(queryClient, todoCacheKeys, v.todoId, now, capturedCalendarEventIds);
        },
      });
      return { originEpoch, originSlug, handle };
    },
    onSuccess: (_res, v, ctx) => {
      if (ctx && !isSameOrgSession(ctx.originEpoch, ctx.originSlug)) return;
      toast(t('timeblock.clearedToast', { title: v.title }), 'success');
    },
    onError: (err, _v, ctx) => {
      rollbackTodoTx(queryClient, ctx?.handle);
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      settleTodoTx(queryClient, ctx?.handle, refresh);
    },
  });

  const focusBlockMutation = useMutation({
    mutationFn: async (v: { title: string; dueOn: string; dueTime: string; durationMinutes: number }) => {
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      const created = await originClient.notes.todos.create({
        title: v.title,
        dueOn: v.dueOn,
        timeZone: viewerTz,
      });
      return originClient.notes.todos.timeblock({
        todoId: created.todoId,
        revision: created.revision,
        dueOn: v.dueOn,
        dueTime: v.dueTime,
        durationMinutes: v.durationMinutes,
        timeZone: viewerTz,
      });
    },
    onMutate: (v) => {
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug });
      const originEpoch = getCacheEpoch(queryClient);
      return { originEpoch, originSlug };
    },
    onSuccess: (_res, v, ctx) => {
      if (ctx && !isSameOrgSession(ctx.originEpoch, ctx.originSlug)) return;
      setTimeblockPrompt(null);
      toast(t('calendar.focusBlockSavedToast', { time: v.dueTime, minutes: v.durationMinutes }), 'success');
    },
    onError: (err, _v, ctx) => {
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        refresh();
      }
    },
  });

  const suggestFreeTimeForDay = (targetDay: string, durationMinutes: number): string => {
    if (!calendarRange.days.includes(targetDay)) return '09:00';
    const slot = findNextFreeTimeboxSlot(
      [targetDay],
      calendarItemsByDay,
      calendarQuery.data?.hours,
      vietnamHolidaysForDays([targetDay]),
      durationMinutes,
      targetDay,
      Date.now(),
      viewerTz,
    );
    return slot?.startTime ?? '09:00';
  };

  const openTeamTaskFocusBlock = (item: MyWorkCalendarItem) => {
    const defaults = focusBlockDefaultsForTask(item);
    if (!defaults.title) return;
    timeblockMutation.reset();
    untimeblockMutation.reset();
    focusBlockMutation.reset();
    const itemStartMin = Number.isFinite(item.startMin) ? item.startMin : null;
    const needsSmartTime = itemStartMin === null || itemStartMin <= 0 || itemStartMin >= 23 * 60 + 45;
    const smartTime = needsSmartTime
      ? suggestFreeTimeForDay(defaults.dueOn, defaults.durationMinutes)
      : defaults.dueTime;
    setTimeblockPrompt({
      todo: null,
      title: defaults.title,
      dueOn: defaults.dueOn,
      dueTime: smartTime,
      durationMinutes: defaults.durationMinutes,
    });
  };

  const quickUpdate = useMutation({
    mutationFn: (v: {
      todoId: string;
      priority?: TodoPriority;
      dueOn?: string | null;
      deadlineDate?: string | null;
      listId?: string | null;
    }) => {
      const meta = callMetaByVarRef.current.get(v);
      callMetaByVarRef.current.delete(v);
      const originSlug = meta?.originSlug ?? slug;
      const originClient = clientForOrg(originSlug);
      const sendUpdate = (full: Todo) => {
        const nextDueOn = v.dueOn !== undefined ? v.dueOn : full.dueOn;
        const nextDueTime = nextDueOn ? full.dueTime : null;
        const nextListId = v.listId !== undefined ? v.listId : full.listId;
        return originClient.notes.todos.update({
          todoId: full.id,
          revision: full.revision,
          title: full.title,
          details: full.details,
          checklist: full.checklist,
          priority: v.priority !== undefined ? v.priority : full.priority,
          tags: full.tags,
          listId: nextListId,
          sectionId: nextListId !== full.listId ? null : full.sectionId,
          dueOn: nextDueOn,
          dueTime: nextDueTime,
          deadlineDate: v.deadlineDate !== undefined ? v.deadlineDate : full.deadlineDate,
          timeZone: v.dueOn !== undefined && nextDueOn !== full.dueOn ? viewerTz : full.timeZone,
        });
      };

      return runSerializedTodoBatchRpc(todoRpcChainRef.current, originSlug, [v.todoId], async () => {
        const preCached = quickUpdatePreFullRef.current.get(v);
        quickUpdatePreFullRef.current.delete(v);
        if (preCached) {
          try {
            return await sendUpdate(preCached);
          } catch (err) {
            if (!isTodoRevisionConflict(err)) throw err;
          }
        }

        const fresh = await originClient.notes.todos.get({ todoId: v.todoId });
        return sendUpdate(fresh);
      });
    },
    onMutate: async (v) => {
      const originSlug = slug;
      callMetaByVarRef.current.set(v, { originSlug });
      const originEpoch = getCacheEpoch(queryClient);
      setInlineDeadlineId(null);
      // Read before marking dirty in enqueueTodoTx so clean single-flight cache hits skip todos.get safely,
      // while overlapping edits on the same todo fall back to server-confirmed todos.get.
      const cachedFull = readFreshCachedTodoForQuickUpdate(queryClient, todoCacheKeys, v.todoId);
      if (cachedFull) quickUpdatePreFullRef.current.set(v, cachedFull);

      const now = new Date();
      let capturedCalendarEventIds: string[] | null = null;
      const handle = await enqueueTodoTx(queryClient, todoCacheKeys, {
        dirtyTodoIds: [v.todoId],
        apply: () => {
          if (v.dueOn === null) {
            capturedCalendarEventIds ??= collectTodoCalendarEventIds(queryClient, todoCacheKeys, v.todoId);
          }
          applyOptimisticTodoQuickUpdate(
            queryClient,
            todoCacheKeys,
            { ...v, viewerTz },
            now,
            capturedCalendarEventIds ?? undefined,
          );
        },
      });
      return { originEpoch, originSlug, handle };
    },
    onError: (err, v, ctx) => {
      quickUpdatePreFullRef.current.delete(v);
      rollbackTodoTx(queryClient, ctx?.handle);
      if (!ctx || isSameOrgSession(ctx.originEpoch, ctx.originSlug)) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _v, ctx) => {
      settleTodoTx(queryClient, ctx?.handle, refresh);
    },
  });

  const startBulkReschedule = (items: readonly TodoSummary[], dueOn: string) => {
    if (list.isPlaceholderData) return;
    const todoIds = items.map((item) => item.id).filter((id) => !isOptimisticTodoId(id));
    if (todoIds.length === 0) return;
    reschedule.mutate({ todoIds, dueOn, bulk: true });
  };
  const openBulkReschedulePrompt = (items: readonly TodoSummary[]) => {
    if (list.isPlaceholderData) return;
    const todoIds = items.map((item) => item.id).filter((id) => !isOptimisticTodoId(id));
    if (todoIds.length === 0) return;
    setReschedulePrompt({ todoIds, bulk: true, dueOn: freshTomorrow() });
  };
  const hasPersistedTodo = (items: readonly TodoSummary[]) => items.some((item) => !isOptimisticTodoId(item.id));

  const handleInlineDueChange = (todoId: string, nextDueOn: string | null) => {
    if (list.isPlaceholderData) return;
    if (nextDueOn !== null) {
      reschedule.mutate({ todoIds: [todoId], dueOn: nextDueOn });
      return;
    }
    quickUpdate.mutate({ todoId, dueOn: null });
  };

  const commitFocusSession = (next: MyWorkFocusSession | null) => {
    focusSessionRef.current = next;
    setFocusSession(next);
    if (next) {
      writeFocusSession(slug, next);
    } else {
      clearFocusSession(slug);
    }
  };

  const refreshProjectTimeQueries = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.timeSummary.key() });
    void queryClient.invalidateQueries({ queryKey: PROJECT_WEEKLY_STATUS_QUERY_PREFIX });
  };

  const stopProjectTimeForFocus = (projectId: string, entryId: string): Promise<void> => {
    if (!writer || !projectsActive) return Promise.resolve();
    const originSlug = slug;
    focusSyncCountRef.current += 1;
    setFocusSyncPending(true);
    const prevStop = focusPendingStopRef.current;
    const run = (async () => {
      if (prevStop) {
        await prevStop;
      }
      try {
        await clientForOrg(originSlug).projects.stopTime({
          projectId,
          entryId,
          idempotencyKey: crypto.randomUUID(),
        });
        refreshProjectTimeQueries();
        toast(t('focus.syncStoppedToast'), 'success');
      } catch (err) {
        toast(t('focus.syncStopErrorToast', { reason: errorMessage(err) }), 'error');
      } finally {
        if (focusSlugRef.current === originSlug) {
          focusSyncCountRef.current = Math.max(0, focusSyncCountRef.current - 1);
          setFocusSyncPending(focusSyncCountRef.current > 0);
        }
      }
    })();
    focusPendingStopRef.current = run;
    void run.finally(() => {
      if (focusPendingStopRef.current === run) {
        focusPendingStopRef.current = null;
      }
    });
    return run;
  };

  const startProjectTimeForFocus = async (projectId: string, taskId: string) => {
    if (!writer || !projectsActive || focusSyncBusyRef.current) return;
    const originSlug = slug;
    focusSyncBusyRef.current = true;
    focusSyncCountRef.current += 1;
    setFocusSyncPending(true);
    try {
      if (focusPendingStopRef.current) {
        await focusPendingStopRef.current;
      }
      const beforeStart = focusSessionRef.current;
      if (
        focusSlugRef.current !== originSlug ||
        !beforeStart ||
        beforeStart.targetKind !== 'task' ||
        beforeStart.targetId !== taskId ||
        beforeStart.projectId !== projectId ||
        !beforeStart.running ||
        beforeStart.mode !== 'focus' ||
        !beforeStart.syncProjectTime ||
        beforeStart.activeTimeEntryId !== null
      ) {
        return;
      }
      const res = await clientForOrg(originSlug).projects.startTime({
        projectId,
        taskId,
        stopExisting: false,
        idempotencyKey: crypto.randomUUID(),
      });
      const latest = focusSessionRef.current;
      if (
        focusSlugRef.current === originSlug &&
        latest &&
        latest.targetKind === 'task' &&
        latest.targetId === taskId &&
        latest.projectId === projectId &&
        latest.running &&
        latest.mode === 'focus' &&
        latest.syncProjectTime
      ) {
        commitFocusSession({ ...latest, activeTimeEntryId: res.entry.id });
        refreshProjectTimeQueries();
        toast(t('focus.syncStartedToast'), 'success');
      } else {
        // Focus session was paused, closed, or switched while startTime was in flight: stop cleanly.
        try {
          await clientForOrg(originSlug).projects.stopTime({
            projectId,
            entryId: res.entry.id,
            idempotencyKey: crypto.randomUUID(),
          });
          refreshProjectTimeQueries();
        } catch {
          // Best-effort cleanup; ignore secondary stop error.
        }
      }
    } catch (err) {
      toast(t('focus.syncErrorToast', { reason: errorMessage(err) }), 'error');
      if (focusSlugRef.current === originSlug) {
        const latest = focusSessionRef.current;
        if (latest && latest.targetKind === 'task' && latest.targetId === taskId && latest.activeTimeEntryId === null) {
          commitFocusSession({ ...latest, syncProjectTime: false });
        }
      }
    } finally {
      focusSyncBusyRef.current = false;
      if (focusSlugRef.current === originSlug) {
        focusSyncCountRef.current = Math.max(0, focusSyncCountRef.current - 1);
        setFocusSyncPending(focusSyncCountRef.current > 0);
      }
    }
  };

  const focusRemainingSeconds = focusSession ? computeRemainingSeconds(focusSession, focusNowMs) : 0;
  const focusCountdownText = focusSession ? formatFocusCountdown(focusRemainingSeconds) : undefined;

  useEffect(() => {
    if (!focusSession?.running) return;
    if (typeof window === 'undefined' || typeof window.setInterval !== 'function') return;
    const syncClock = () => setFocusNowMs(Date.now());
    const interval = window.setInterval(syncClock, 500);
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        syncClock();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.clearInterval === 'function') {
        window.clearInterval(interval);
      }
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }, [focusSession?.running]);

  useEffect(() => {
    if (!focusSession || !focusSession.running || focusRemainingSeconds > 0) return;
    if (
      focusSession.mode === 'focus' &&
      focusSession.activeTimeEntryId &&
      focusSession.projectId &&
      (me.isPending || work.isPending)
    ) {
      return;
    }
    const now = Date.now();
    if (focusSession.mode === 'focus') {
      if (focusSession.activeTimeEntryId && focusSession.projectId) {
        void stopProjectTimeForFocus(focusSession.projectId, focusSession.activeTimeEntryId);
      }
      const next = {
        ...advanceFocusPhase(focusSession, {
          completed: true,
          nowMs: now,
          autoStart: false,
          focusDurationSeconds: preferredFocusMinutes * 60,
        }),
        activeTimeEntryId: null,
      };
      commitFocusSession(next);
      toast(t('focus.focusCompleteToast', { title: focusSession.title }), 'success');
      return;
    }
    const next = advanceFocusPhase(focusSession, {
      completed: false,
      nowMs: now,
      autoStart: false,
      focusDurationSeconds: preferredFocusMinutes * 60,
    });
    commitFocusSession(next);
    toast(t('focus.breakCompleteToast'), 'success');
  }, [focusSession, focusRemainingSeconds, preferredFocusMinutes, me.isPending, work.isPending, writer, projectsActive]);

  const startFocusForTarget = (target: {
    targetKind: 'todo' | 'task';
    targetId: string;
    projectId: string | null;
    title: string;
  }) => {
    const existing = focusSessionRef.current;
    if (existing?.activeTimeEntryId && existing.projectId) {
      void stopProjectTimeForFocus(existing.projectId, existing.activeTimeEntryId);
    }
    const now = Date.now();
    const keepCompleted =
      existing && existing.targetKind === target.targetKind && existing.targetId === target.targetId
        ? existing.completedPomodoros
        : 0;
    const next = createFocusSession({
      targetKind: target.targetKind,
      targetId: target.targetId,
      projectId: target.projectId,
      title: target.title,
      durationSeconds: preferredFocusMinutes * 60,
      nowMs: now,
      autoStart: true,
      syncProjectTime: false,
      completedPomodoros: keepCompleted,
    });
    setFocusNowMs(now);
    commitFocusSession(next);
  };

  const handleToolbarFocusClick = () => {
    if (focusSessionRef.current) {
      setFocusOverlayOpen(true);
      return;
    }
    const selectedTodo = visibleSelected
      ? filtered.todos.find((item) => item.id === visibleSelected && item.status === 'open')
      : undefined;
    if (selectedTodo) {
      startFocusForTarget({
        targetKind: 'todo',
        targetId: selectedTodo.id,
        projectId: null,
        title: selectedTodo.title,
      });
      return;
    }
    const selectedTask = visibleSelected ? filtered.tasks.find((task) => task.id === visibleSelected) : undefined;
    if (selectedTask) {
      startFocusForTarget({
        targetKind: 'task',
        targetId: selectedTask.id,
        projectId: projectsActive ? (selectedTask.project?.id ?? null) : null,
        title: taskTitleText(selectedTask),
      });
      return;
    }
    startFocusForTarget({
      targetKind: 'todo',
      targetId: 'general',
      projectId: null,
      title: t('focus.generalSessionTitle'),
    });
  };

  const handleFocusToggleRunning = () => {
    const cur = focusSessionRef.current;
    if (!cur) return;
    const now = Date.now();
    setFocusNowMs(now);
    if (cur.running) {
      if (cur.activeTimeEntryId && cur.projectId) {
        void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
      }
      commitFocusSession({ ...pauseFocusSession(cur, now), activeTimeEntryId: null });
      return;
    }
    const resumed = resumeFocusSession(cur, now);
    commitFocusSession(resumed);
    if (resumed.mode === 'focus' && resumed.syncProjectTime && resumed.projectId && !resumed.activeTimeEntryId) {
      void startProjectTimeForFocus(resumed.projectId, resumed.targetId);
    }
  };

  const handleFocusReset = () => {
    const cur = focusSessionRef.current;
    if (!cur) return;
    if (cur.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    commitFocusSession({
      ...cur,
      remainingSeconds: cur.durationSeconds,
      running: false,
      startedAtMs: null,
      activeTimeEntryId: null,
    });
  };

  const handleFocusSkipPhase = () => {
    const cur = focusSessionRef.current;
    if (!cur) return;
    if (cur.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    const now = Date.now();
    setFocusNowMs(now);
    commitFocusSession({
      ...advanceFocusPhase(cur, {
        completed: false,
        nowMs: now,
        autoStart: false,
        focusDurationSeconds: preferredFocusMinutes * 60,
      }),
      activeTimeEntryId: null,
    });
  };

  const handleFocusSelectMinutes = (minutes: number) => {
    const clamped = Math.min(FOCUS_CUSTOM_MAX_MINUTES, Math.max(FOCUS_CUSTOM_MIN_MINUTES, Math.round(minutes)));
    setPreferredFocusMinutes(clamped);
    const cur = focusSessionRef.current;
    if (!cur) return;
    if (cur.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    const now = Date.now();
    setFocusNowMs(now);
    commitFocusSession({
      ...advanceFocusPhase(cur, {
        completed: false,
        nowMs: now,
        autoStart: false,
        nextMode: 'focus',
        focusDurationSeconds: clamped * 60,
      }),
      activeTimeEntryId: null,
    });
  };

  const handleFocusSelectBreak = (mode: 'short_break' | 'long_break') => {
    const cur = focusSessionRef.current;
    if (!cur) return;
    if (cur.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    const now = Date.now();
    setFocusNowMs(now);
    commitFocusSession({
      ...advanceFocusPhase(cur, {
        completed: false,
        nowMs: now,
        autoStart: false,
        nextMode: mode,
      }),
      activeTimeEntryId: null,
    });
  };

  const handleFocusToggleSyncProjectTime = (enabled: boolean) => {
    const cur = focusSessionRef.current;
    if (!cur || !cur.projectId || !writer || !projectsActive) return;
    if (enabled) {
      const next = { ...cur, syncProjectTime: true };
      commitFocusSession(next);
      if (next.running && next.mode === 'focus' && !next.activeTimeEntryId) {
        void startProjectTimeForFocus(cur.projectId, cur.targetId);
      }
      return;
    }
    if (cur.activeTimeEntryId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    commitFocusSession({ ...cur, syncProjectTime: false, activeTimeEntryId: null });
  };

  const focusTargetTodo =
    focusSession && focusSession.targetKind === 'todo' && focusSession.targetId !== 'general'
      ? (work.data?.todos ?? todos).find((item) => item.id === focusSession.targetId && item.status === 'open')
      : undefined;
  const canCompleteFocusTarget =
    focusSession !== null &&
    (focusSession.targetKind === 'task' || (writer && focusSession.targetKind === 'todo' && Boolean(focusTargetTodo)));

  const handleFocusCompleteTarget = () => {
    const cur = focusSessionRef.current;
    if (!cur) return;
    if (cur.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    if (cur.targetKind === 'todo') {
      if (writer && focusTargetTodo) {
        act.mutate({
          what: 'complete',
          todoId: focusTargetTodo.id,
          title: focusTargetTodo.title,
          dueOn: focusTargetTodo.dueOn,
          timeZone: focusTargetTodo.timeZone,
          recurrence: focusTargetTodo.recurrence,
        });
      }
      setFocusOverlayOpen(false);
      commitFocusSession(null);
      return;
    }
    const taskId = cur.targetId;
    setFocusOverlayOpen(false);
    commitFocusSession(null);
    void navigate({ to: '/$slug/tasks/$id', params: { slug, id: taskId } });
  };

  const handleFocusClose = () => {
    const cur = focusSessionRef.current;
    if (cur?.activeTimeEntryId && cur.projectId) {
      void stopProjectTimeForFocus(cur.projectId, cur.activeTimeEntryId);
    }
    setFocusOverlayOpen(false);
    commitFocusSession(null);
  };

  useEffect(() => {
    const applySelection = (sel: MyWorkNavSelection | null) => {
      if (!sel) return;
      setSelected(null);
      setEditing(null);
      setPendingOpenOptimisticId(null);
      if (sel.bucket === 'upcoming') {
        setView('upcoming');
        setListFilter('all');
        setSelectedDayFilter(null);
      } else if (sel.bucket === 'inbox') {
        setView('open');
        setListFilter('inbox');
        setSelectedDayFilter(null);
      } else if (sel.bucket === 'today') {
        setView('open');
        setListFilter('all');
        setSelectedDayFilter(today);
        setWeekAnchor(today);
      } else if (sel.bucket === 'list' && sel.listId) {
        setView('open');
        setListFilter(sel.listId);
        setSelectedDayFilter(null);
      } else {
        setView('open');
        setListFilter('all');
        setSelectedDayFilter(null);
      }
    };
    const pending = peekPendingMyWorkNav();
    if (pending) {
      clearPendingMyWorkNav();
      if (typeof window !== 'undefined' && typeof window.history?.replaceState === 'function') {
        window.history.replaceState(window.history.state, '', buildMyWorkHref(slug, pending));
      }
      notifyMyWorkNavSelect(pending);
      applySelection(pending);
    }
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    const onSelect = (event: Event) => {
      applySelection((event as CustomEvent<MyWorkNavSelection>).detail ?? null);
    };
    const onPopState = () => {
      const search = typeof window.location?.search === 'string' ? window.location.search : '';
      const calSearch = parseMyWorkCalendarSearch(search);
      if (calSearch.openCalendar) {
        if (calSearch.day) setCalendarAnchor(calSearch.day);
        setView('calendar');
        return;
      }
      applySelection(parseMyWorkSearch(search) ?? { bucket: 'all' });
    };
    window.addEventListener(MY_WORK_NAV_SELECT_EVENT, onSelect);
    window.addEventListener('popstate', onPopState);
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(MY_WORK_NAV_SELECT_EVENT, onSelect);
        window.removeEventListener('popstate', onPopState);
      }
    };
  }, [slug, today]);

  const shortcuts = useRef<Partial<Record<MyWorkKeyboardAction, () => void>>>({});
  // Keep shortcut handlers synchronized at commit time (layout phase) so a keydown dispatched right after
  // DOM commit (e.g. X right after J sets aria-current="true") never reads stale previous-render handlers (#11373).
  useIsomorphicLayoutEffect(() => {
    const selectedTodo = visibleSelected ? filtered.todos.find((x) => x.id === visibleSelected) : undefined;
    const selectedTask = !selectedTodo && visibleSelected ? filtered.tasks.find((x) => x.id === visibleSelected) : undefined;
    const setFocusedPriority = (priority: TodoPriority) => {
      if (isListTransitioning || !writer || !selectedTodo || isOptimisticTodoId(selectedTodo.id) || selectedTodo.status !== 'open' || selectedTodo.priority === priority) return;
      quickUpdate.mutate({ todoId: selectedTodo.id, priority });
    };
    const toggleSelectedTodoComplete = (todo: TodoSummary) => {
      if (todo.status === 'done') {
        if (isOptimisticTodoId(todo.id)) return;
        act.mutate({ what: 'reopen', todoId: todo.id });
        return;
      }
      if (todo.status !== 'open') return;
      if (isOptimisticTodoId(todo.id)) {
        const reconciledId = getReconciledTodoId(queryClient, todo.id);
        if (reconciledId) {
          const liveTodo = findTodoInCaches(queryClient, todoCacheKeys, reconciledId) ?? todo;
          if (liveTodo.status !== 'open') return;
          act.mutate({
            what: 'complete',
            todoId: reconciledId,
            title: liveTodo.title,
            dueOn: liveTodo.dueOn,
            timeZone: liveTodo.timeZone,
            recurrence: liveTodo.recurrence,
          });
          return;
        }
        pendingCompleteOptimisticRef.current.set(todo.id, {
          tempId: todo.id,
          originEpoch: getCacheEpoch(queryClient),
          originSlug: slug,
          title: todo.title,
          dueOn: todo.dueOn,
          timeZone: todo.timeZone,
          recurrence: todo.recurrence,
        });
        return;
      }
      const liveTodo = findTodoInCaches(queryClient, todoCacheKeys, todo.id);
      if (liveTodo && liveTodo.status !== 'open') return;
      act.mutate({
        what: 'complete',
        todoId: todo.id,
        title: todo.title,
        dueOn: todo.dueOn,
        timeZone: todo.timeZone,
        recurrence: todo.recurrence,
      });
    };
    shortcuts.current = {
      quickAdd: () => quickAdd.current?.focus(),
      search: () => searchInputRef.current?.focus(),
      next: () => setSelected(stepSelection(order, visibleSelected, 1)),
      previous: () => setSelected(stepSelection(order, visibleSelected, -1)),
      toggleDisplay: () => setDisplayOpen((open) => !open),
      toggleLayout: () => setLayoutMode(layoutMode === 'table' ? 'list' : 'table'),
      toggleSplitCalendar: () => setSplitCalendarOpen(!splitCalendarOpen),
      toggleShortcuts: () => setShortcutsOpen((open) => !open),
      ...(selectedTodo &&
      !isListTransitioning &&
      (needsWork || view === 'done') &&
      (selectedTodo.status === 'open' || (selectedTodo.status === 'done' && !isOptimisticTodoId(selectedTodo.id)))
        ? {
            toggleComplete: () => toggleSelectedTodoComplete(selectedTodo),
          }
        : {}),
      ...(selectedTodo && !isListTransitioning && view !== 'trash'
        ? {
            open: () => openTodoEditor(selectedTodo.id),
          }
        : selectedTask
          ? {
              open: () => {
                void navigate({ to: '/$slug/tasks/$id', params: { slug, id: selectedTask.id } });
              },
            }
          : {}),
      ...(selectedTodo && !isListTransitioning && writer && selectedTodo.status === 'open'
        ? {
            priority1: () => setFocusedPriority(1),
            priority2: () => setFocusedPriority(2),
            priority3: () => setFocusedPriority(3),
            priority4: () => setFocusedPriority(4),
          }
        : {}),
    };
  });
  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      typeof window.addEventListener !== 'function' ||
      typeof window.removeEventListener !== 'function'
    ) {
      return;
    }
    let pendingOpenFrame: number | null = null;
    const cancelPendingOpen = () => {
      if (pendingOpenFrame !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(pendingOpenFrame);
      }
      pendingOpenFrame = null;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      const action = matchMyWorkKeyboardShortcut(event, {
        shortcutsDialogOpen: shortcutsOpenRef.current,
      });
      const handler = action ? shortcuts.current[action] : undefined;
      if (!handler) return;
      event.preventDefault();
      event.stopPropagation();
      cancelPendingOpen();
      // Defer opening the detail modal until the next frame so the triggering keystroke
      // (e.g. `e`) finishes before modal/title autofocus moves focus into the title input.
      if (action === 'open' && typeof requestAnimationFrame === 'function') {
        pendingOpenFrame = requestAnimationFrame(() => {
          pendingOpenFrame = null;
          handler();
        });
        return;
      }
      handler();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      cancelPendingOpen();
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('keydown', onKey);
      }
    };
  }, []);
  // The selected row stays in view as J and K move it.
  useEffect(() => {
    if (visibleSelected) document.querySelector(`[data-todo-id="${visibleSelected}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [visibleSelected]);

  const dayBucketHeading = (day: string) => {
    const weekday = formatDayBucketWeekday(day, locale);
    const shortDate = formatDayBucketShort(day, locale);
    if (day === today) return `${t('upcoming.todayLabel')} (${weekday}, ${shortDate})`;
    if (day === tomorrow) return `${t('upcoming.tomorrowLabel')} (${weekday}, ${shortDate})`;
    return `${weekday}, ${f.date(day)}`;
  };

  const splitRailItems = calendarItemsByDay[splitRailDay] ?? [];
  const showSplitCalendar = splitCalendarOpen && view !== 'calendar' && needsWork;
  const displayProps = displayPrefs.properties;
  const showListCol = view === 'upcoming' || displayProps.list;
  const showActionsCol = view !== 'done';
  const deadlineCellVis = showSplitCalendar ? 'hidden xl:block' : 'hidden lg:block';
  const listCellVis = showSplitCalendar ? 'hidden xl:block' : 'hidden lg:block';
  const tableGridClass = myWorkTableGridClass({
    due: displayProps.due,
    deadline: displayProps.deadline,
    list: showListCol,
    actions: showActionsCol,
    compactWidth: showSplitCalendar,
  });

  const isTodoFocusActive = (todoId: string) =>
    focusSession?.targetKind === 'todo' && focusSession.targetId === todoId;

  const renderTodoActionButtons = (todo: TodoSummary, group: readonly TodoSummary[], layout: 'list' | 'table') => {
    const persistedGroup = group.filter((item) => !isOptimisticTodoId(item.id));
    const isRowLocked = isOptimisticTodoId(todo.id) || isListTransitioning;
    const up = view === 'open' && displayPrefs.sortBy === 'manual' ? moveTarget(persistedGroup, todo.id, 'up') : null;
    const down = view === 'open' && displayPrefs.sortBy === 'manual' ? moveTarget(persistedGroup, todo.id, 'down') : null;
    const focusActiveRow = isTodoFocusActive(todo.id);
    const revealClass =
      view === 'trash' || focusActiveRow
        ? ''
        : 'transition-opacity motion-reduce:transition-none md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100';
    const hasActions =
      (needsWork && todo.status === 'open' && writer) ||
      (view === 'open' && todo.status === 'open') ||
      view === 'open' ||
      view === 'trash';
    if (!hasActions) return null;
    return (
      <div
        data-testid="todo-row-actions"
        className={cn(
          'flex flex-wrap items-center gap-1',
          layout === 'list' ? 'ml-auto' : 'justify-end',
          revealClass,
        )}
      >
        {needsWork && todo.status === 'open' && writer && (
          <>
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="max-md:min-h-11"
              disabled={isRowLocked}
              onClick={() => {
                if (isRowLocked) return;
                timeblockMutation.reset();
                untimeblockMutation.reset();
                setTimeblockPrompt({
                  todo,
                  dueOn: todo.dueOn ?? today,
                  dueTime: todo.dueTime ?? '09:00',
                  durationMinutes: todo.durationMinutes ?? 30,
                });
              }}
              data-testid="todo-timeblock-trigger"
            >
              {t('timeblock.button')}
              <span className="sr-only"> ({todo.title})</span>
            </Button>
            {todo.dueTime !== null && todo.durationMinutes !== null && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="max-md:min-h-11"
                disabled={isRowLocked}
                onClick={() => !isRowLocked && untimeblockMutation.mutate({ todoId: todo.id, revision: todo.revision, title: todo.title })}
                data-testid="todo-untimeblock-btn"
              >
                {t('timeblock.clear')}
              </Button>
            )}
          </>
        )}
        {view === 'open' && todo.status === 'open' && (
          <Button
            type="button"
            variant={focusActiveRow ? 'secondary' : 'ghost'}
            size="icon-xs"
            disabled={isRowLocked}
            data-testid={`my-work-focus-trigger-${todo.id}`}
            aria-label={t('focus.startFor', { title: todo.title })}
            onClick={() =>
              !isRowLocked &&
              startFocusForTarget({
                targetKind: 'todo',
                targetId: todo.id,
                projectId: null,
                title: todo.title,
              })
            }
            className="shrink-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
          >
            <ProjectIcon name="play" className="size-3.5" />
          </Button>
        )}
        {view === 'open' && (
          <span className="inline-flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!up || isRowLocked || isOptimisticTodoId(up.anchorId)}
              aria-label={t('moveUp', { title: todo.title })}
              onClick={() => up && !isRowLocked && !isOptimisticTodoId(up.anchorId) && act.mutate({ what: 'reorder', todoId: todo.id, ...up })}
              className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            >
              ↑
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={!down || isRowLocked || isOptimisticTodoId(down.anchorId)}
              aria-label={t('moveDown', { title: todo.title })}
              onClick={() => down && !isRowLocked && !isOptimisticTodoId(down.anchorId) && act.mutate({ what: 'reorder', todoId: todo.id, ...down })}
              className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
            >
              ↓
            </Button>
          </span>
        )}
        {view === 'trash' && todo.deletedAt !== null && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="max-md:min-h-11"
            disabled={isRowLocked}
            onClick={() => !isRowLocked && act.mutate({ what: 'restore', todoId: todo.id })}
          >
            {t('restore')}
          </Button>
        )}
      </div>
    );
  };

  const row = (todo: TodoSummary, group: readonly TodoSummary[]) => {
    const todoList = todo.listId ? listById.get(todo.listId) : undefined;
    const isOptimisticRow = isOptimisticTodoId(todo.id);
    const isRowLocked = isOptimisticRow || isListTransitioning;
    const canDragUpcoming = view === 'upcoming' && todo.status === 'open' && editing !== todo.id && !isRowLocked;
    const canDragReorder =
      view === 'open'
      && displayPrefs.sortBy === 'manual'
      && displayPrefs.groupBy === 'due'
      && writer
      && todo.status === 'open'
      && editing !== todo.id
      && !isRowLocked;
    const canDrag = canDragUpcoming || canDragReorder;
    const isDropBefore = reorderDropTarget?.todoId === todo.id && reorderDropTarget.place === 'before';
    const isDropAfter = reorderDropTarget?.todoId === todo.id && reorderDropTarget.place === 'after';
    return (
      <li
        key={todo.id}
        data-todo-id={todo.id}
        data-testid="todo-row"
        aria-current={visibleSelected === todo.id ? 'true' : undefined}
        draggable={canDrag}
        onDragStart={
          canDrag
            ? (e) => {
                e.dataTransfer.setData(TODO_DRAG_MIME, todo.id);
                e.dataTransfer.setData('text/plain', todo.id);
                e.dataTransfer.effectAllowed = 'move';
                draggedTodoIdRef.current = todo.id;
                setDraggedTodoId(todo.id);
              }
            : undefined
        }
        onDragOver={
          canDragReorder
            ? (e) => {
                const draggedId = draggedTodoIdRef.current || draggedTodoId;
                if (!draggedId || draggedId === todo.id || !group.some((item) => item.id === draggedId)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = e.currentTarget.getBoundingClientRect();
                const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                setReorderDropTarget((cur) => (cur?.todoId === todo.id && cur.place === place ? cur : { todoId: todo.id, place }));
              }
            : undefined
        }
        onDragLeave={
          canDragReorder
            ? (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setReorderDropTarget((cur) => (cur?.todoId === todo.id ? null : cur));
                }
              }
            : undefined
        }
        onDrop={
          canDragReorder
            ? (e) => {
                const draggedId = e.dataTransfer.getData(TODO_DRAG_MIME) || draggedTodoIdRef.current || draggedTodoId;
                setReorderDropTarget(null);
                setDraggedTodoId(null);
                draggedTodoIdRef.current = null;
                if (
                  !draggedId ||
                  draggedId === todo.id ||
                  isRowLocked ||
                  isOptimisticTodoId(draggedId) ||
                  !group.some((item) => item.id === draggedId)
                ) {
                  return;
                }
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                act.mutate({ what: 'reorder', todoId: draggedId, place, anchorId: todo.id });
              }
            : undefined
        }
        onDragEnd={
          canDrag
            ? () => {
                draggedTodoIdRef.current = null;
                setDraggedTodoId(null);
                setDropDay(null);
                setReorderDropTarget(null);
              }
            : undefined
        }
        className={cn(
          'ludy-cv-row group flex flex-wrap items-center gap-2 px-3 py-2.5 sm:gap-2.5 md:py-2 hover:bg-muted/25',
          visibleSelected === todo.id && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
          (draggedTodoId === todo.id || isOptimisticRow) && 'opacity-70',
          isDropBefore && 'border-t-2 border-t-primary',
          isDropAfter && 'border-b-2 border-b-primary',
        )}
      >
        {(needsWork || view === 'done') && (todo.status === 'open' || todo.status === 'done') ? (
          <TodoPriorityCheckbox
            priority={todo.priority}
            checked={todo.status === 'done'}
            ariaLabel={todo.status === 'done' ? t('reopenTodo', { title: todo.title }) : t('completeTodo', { title: todo.title })}
            disabled={isRowLocked}
            onCheckedChange={(checked) => {
              if (isRowLocked) return;
              act.mutate(
                checked
                  ? { what: 'complete', todoId: todo.id, title: todo.title, dueOn: todo.dueOn, timeZone: todo.timeZone, recurrence: todo.recurrence }
                  : { what: 'reopen', todoId: todo.id },
              );
            }}
          />
        ) : needsWork || view === 'done' ? (
          // A handed-over to-do has no checkbox; the space keeps its title in line with the others.
          <span aria-hidden="true" className="size-4 shrink-0" />
        ) : null}
        <button
          type="button"
          data-testid="todo-title"
          className={cn('min-h-6 min-w-40 flex-1 truncate text-left text-sm text-foreground hover:underline focus-visible:underline focus-visible:outline-none', todo.status === 'done' && 'text-subtle-foreground line-through')}
          onClick={() => openTodoEditor(todo.id)}
        >
          {todo.title}
        </button>
        {displayProps.priority && (
          <MyWorkInlinePriorityPopover
            todoId={todo.id}
            todoTitle={todo.title}
            priority={todo.priority}
            editable={writer && todo.status === 'open' && view !== 'trash' && !isRowLocked}
            pending={isRowLocked}
            onSelectPriority={(priority) => !isRowLocked && quickUpdate.mutate({ todoId: todo.id, priority })}
          />
        )}
        {displayProps.tags &&
          todo.tags.map((tag) => (
            <Button
              key={tag}
              type="button"
              variant={tagFilter === tag ? 'secondary' : 'ghost'}
              size="xs"
              data-testid="todo-tag-chip"
              aria-label={t('tagShow', { tag })}
              onClick={() => {
                setTagFilter((current) => (current === tag ? '' : tag));
                setSelected(null);
              }}
              className={cn(
                'h-auto shrink-0 rounded-full px-1.5 py-0.5 text-xs font-normal max-md:min-h-11',
                tagFilter === tag ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
              )}
            >
              #{tag}
            </Button>
          ))}
        {displayProps.list && effectiveListFilter === 'all' && todoList && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="todo-list-badge"
            onClick={() => {
              setListFilter(todoList.id);
              setSelected(null);
            }}
            className="h-auto gap-1.5 rounded-full px-1.5 py-0.5 text-xs text-subtle-foreground hover:text-foreground max-md:min-h-11"
          >
            <span className={cn('size-2 rounded-full', LIST_COLOR_DOT[todoList.color ?? 'slate'])} aria-hidden="true" />
            <span className="max-w-28 truncate">{todoList.name}</span>
          </Button>
        )}
        {displayProps.steps && todo.steps.total > 0 && (
          <span className="text-xs text-subtle-foreground tabular-nums" aria-label={t('stepsDone', { done: String(todo.steps.done), total: String(todo.steps.total) })}>
            {todo.steps.done}/{todo.steps.total}
          </span>
        )}
        <TodoSourceBadge sourceNote={todo.sourceNote} slug={slug} />
        {todo.tainted && (
          <Tooltip>
            <TooltipTrigger render={<Badge variant="proposal" data-testid="todo-tainted-badge" />}>
              {t('proposalMark')}
            </TooltipTrigger>
            <TooltipContent>{t('taintedTodoHint')}</TooltipContent>
          </Tooltip>
        )}
        <TodoRecurrenceBadge recurrence={todo.recurrence} />
        <DueChip todo={todo} showDue={displayProps.due} showTimeblock={displayProps.timeblock} />
        {displayProps.due && writer && todo.status === 'open' && (
          <MyWorkInlineDuePopover
            todoTitle={todo.title}
            dueOn={todo.dueOn}
            today={today}
            tomorrow={tomorrow}
            thisWeekend={thisWeekend}
            nextMonday={nextMon}
            locale={locale}
            open={inlineDueId === todo.id}
            onOpenChange={(open) => {
              if (open) setInlineDeadlineId(null);
              setInlineDueId(open ? todo.id : null);
            }}
            pending={isRowLocked}
            onSelectDueOn={(nextDueOn) => handleInlineDueChange(todo.id, nextDueOn)}
          />
        )}
        {displayProps.deadline && <DeadlineChip deadlineDate={todo.deadlineDate} today={today} />}
        {view === 'upcoming' && todo.status === 'open' && (
          <div className="flex flex-wrap items-center gap-1" data-testid="todo-upcoming-move">
            {todo.dueOn && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isRowLocked}
                  aria-label={t('upcoming.prevDay', { title: todo.title })}
                  onClick={() => !isRowLocked && reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, -1) })}
                  data-testid="todo-move-prev-day"
                >
                  ‹
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isRowLocked}
                  aria-label={t('upcoming.nextDay', { title: todo.title })}
                  onClick={() => !isRowLocked && reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, 1) })}
                  data-testid="todo-move-next-day"
                >
                  ›
                </Button>
              </>
            )}
            <NativeSelect
              aria-label={t('upcoming.moveDateLabel', { title: todo.title })}
              value=""
              disabled={isRowLocked}
              onChange={(e) => {
                if (isRowLocked) return;
                const value = e.target.value;
                if (!value) return;
                if (value === '__pick__') {
                  setReschedulePrompt({ todoIds: [todo.id], bulk: false, dueOn: todo.dueOn ?? tomorrow });
                  return;
                }
                reschedule.mutate({ todoIds: [todo.id], dueOn: value });
              }}
              className="h-8 min-w-0 text-xs"
              data-testid="todo-move-date-select"
            >
              <NativeSelectOption value="">{t('upcoming.moveDatePlaceholder')}</NativeSelectOption>
              {quickMoveDays.map((day) => (
                <NativeSelectOption key={day} value={day}>
                  {dayBucketHeading(day)}
                </NativeSelectOption>
              ))}
              <NativeSelectOption value="__pick__">{t('upcoming.pickOtherDate')}</NativeSelectOption>
            </NativeSelect>
          </div>
        )}
        {/* Handed over (#1674): the work is now the team's task, opened from here. */}
        {todo.status === 'handed_over' && todo.taskId && (
          <Link
            to="/$slug/tasks/$id"
            params={{ slug, id: todo.taskId }}
            data-testid="todo-handed-over"
            className={cn('inline-flex min-w-0 max-w-full items-center gap-1 min-h-6 text-xs text-link hover:underline', PHONE_TARGET)}
          >
            <Badge variant="secondary">{t('handedOver')}</Badge>
            <span className="truncate">{t('openTask')}</span>
          </Link>
        )}
        {view === 'done' && todo.doneAt && <span className="text-xs text-subtle-foreground">{t('doneOn', { at: f.dateTime(todo.doneAt) })}</span>}
        {renderTodoActionButtons(todo, group, 'list')}
      </li>
    );
  };

  const tableRowsForTodo = (todo: TodoSummary, group: readonly TodoSummary[]) => {
    const todoList = todo.listId ? listById.get(todo.listId) : undefined;
    const isOptimisticRow = isOptimisticTodoId(todo.id);
    const isRowLocked = isOptimisticRow || isListTransitioning;
    const canDragUpcoming = view === 'upcoming' && todo.status === 'open' && editing !== todo.id && !isRowLocked;
    const canDragReorder =
      view === 'open'
      && displayPrefs.sortBy === 'manual'
      && displayPrefs.groupBy === 'due'
      && writer
      && todo.status === 'open'
      && editing !== todo.id
      && !isRowLocked;
    const canDrag = canDragUpcoming || canDragReorder;
    const isDropBefore = reorderDropTarget?.todoId === todo.id && reorderDropTarget.place === 'before';
    const isDropAfter = reorderDropTarget?.todoId === todo.id && reorderDropTarget.place === 'after';
    const isEditingDue = inlineDueId === todo.id;
    const isEditingDeadline = inlineDeadlineId === todo.id;
    return [
      <div
        role="row"
        key={todo.id}
        data-todo-id={todo.id}
        data-testid="todo-row"
        aria-current={visibleSelected === todo.id ? 'true' : undefined}
        draggable={canDrag}
        onDragStart={
          canDrag
            ? (e) => {
                e.dataTransfer.setData(TODO_DRAG_MIME, todo.id);
                e.dataTransfer.setData('text/plain', todo.id);
                e.dataTransfer.effectAllowed = 'move';
                draggedTodoIdRef.current = todo.id;
                setDraggedTodoId(todo.id);
              }
            : undefined
        }
        onDragOver={
          canDragReorder
            ? (e) => {
                const draggedId = draggedTodoIdRef.current || draggedTodoId;
                if (!draggedId || draggedId === todo.id || !group.some((item) => item.id === draggedId)) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const rect = e.currentTarget.getBoundingClientRect();
                const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                setReorderDropTarget((cur) => (cur?.todoId === todo.id && cur.place === place ? cur : { todoId: todo.id, place }));
              }
            : undefined
        }
        onDragLeave={
          canDragReorder
            ? (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setReorderDropTarget((cur) => (cur?.todoId === todo.id ? null : cur));
                }
              }
            : undefined
        }
        onDrop={
          canDragReorder
            ? (e) => {
                const draggedId = e.dataTransfer.getData(TODO_DRAG_MIME) || draggedTodoIdRef.current || draggedTodoId;
                setReorderDropTarget(null);
                setDraggedTodoId(null);
                draggedTodoIdRef.current = null;
                if (
                  !draggedId ||
                  draggedId === todo.id ||
                  isRowLocked ||
                  isOptimisticTodoId(draggedId) ||
                  !group.some((item) => item.id === draggedId)
                ) {
                  return;
                }
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                const place: 'before' | 'after' = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                act.mutate({ what: 'reorder', todoId: draggedId, place, anchorId: todo.id });
              }
            : undefined
        }
        onDragEnd={
          canDrag
            ? () => {
                draggedTodoIdRef.current = null;
                setDraggedTodoId(null);
                setDropDay(null);
                setReorderDropTarget(null);
              }
            : undefined
        }
        className={cn(
          tableGridClass,
          'ludy-cv-row group border-b border-border/60 last:border-b-0 hover:bg-muted/25',
          visibleSelected === todo.id && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
          (draggedTodoId === todo.id || isOptimisticRow) && 'opacity-70',
          isDropBefore && 'border-t-2 border-t-primary',
          isDropAfter && 'border-b-2 border-b-primary',
        )}
      >
        <div role="cell" className="min-w-0 overflow-hidden px-3 py-1.5">
          <div
            className={cn(
              'flex min-w-0 flex-wrap items-center gap-2',
              !(todo.dueTime !== null && todo.durationMinutes !== null) && 'md:flex-nowrap md:overflow-hidden',
            )}
          >
            {(needsWork || view === 'done') && (todo.status === 'open' || todo.status === 'done') ? (
              <TodoPriorityCheckbox
                priority={todo.priority}
                checked={todo.status === 'done'}
                ariaLabel={todo.status === 'done' ? t('reopenTodo', { title: todo.title }) : t('completeTodo', { title: todo.title })}
                disabled={isRowLocked}
                onCheckedChange={(checked) => {
                  if (isRowLocked) return;
                  act.mutate(
                    checked
                      ? { what: 'complete', todoId: todo.id, title: todo.title, dueOn: todo.dueOn, timeZone: todo.timeZone, recurrence: todo.recurrence }
                      : { what: 'reopen', todoId: todo.id },
                  );
                }}
              />
            ) : needsWork || view === 'done' ? (
              <span aria-hidden="true" className="size-4 shrink-0" />
            ) : null}
            <button
              type="button"
              data-testid="todo-title"
              className={cn(
                'min-h-6 min-w-32 flex-1 truncate text-left text-sm text-foreground hover:underline focus-visible:underline focus-visible:outline-none md:min-w-0',
                todo.status === 'done' && 'text-subtle-foreground line-through',
              )}
              onClick={() => openTodoEditor(todo.id)}
            >
              {todo.title}
            </button>
            {displayProps.priority && (
              <MyWorkInlinePriorityPopover
                todoId={todo.id}
                todoTitle={todo.title}
                priority={todo.priority}
                editable={writer && todo.status === 'open' && view !== 'trash' && !isRowLocked}
                pending={isRowLocked}
                onSelectPriority={(priority) => !isRowLocked && quickUpdate.mutate({ todoId: todo.id, priority })}
              />
            )}
            {displayProps.tags &&
              todo.tags.map((tag) => (
                <Button
                  key={tag}
                  type="button"
                  variant={tagFilter === tag ? 'secondary' : 'ghost'}
                  size="xs"
                  data-testid="todo-tag-chip"
                  aria-label={t('tagShow', { tag })}
                  onClick={() => {
                    setTagFilter((current) => (current === tag ? '' : tag));
                    setSelected(null);
                  }}
                  className={cn(
                    'h-auto shrink-0 rounded-full px-1.5 py-0.5 text-xs font-normal max-md:min-h-11',
                    tagFilter === tag ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  #{tag}
                </Button>
              ))}
            {displayProps.steps && todo.steps.total > 0 && (
              <span className="shrink-0 text-xs text-subtle-foreground tabular-nums" aria-label={t('stepsDone', { done: String(todo.steps.done), total: String(todo.steps.total) })}>
                {todo.steps.done}/{todo.steps.total}
              </span>
            )}
            <TodoSourceBadge sourceNote={todo.sourceNote} slug={slug} />
            {todo.tainted && (
              <Tooltip>
                <TooltipTrigger render={<Badge variant="proposal" data-testid="todo-tainted-badge" />}>
                  {t('proposalMark')}
                </TooltipTrigger>
                <TooltipContent>{t('taintedTodoHint')}</TooltipContent>
              </Tooltip>
            )}
            <TodoRecurrenceBadge recurrence={todo.recurrence} />
            {!displayProps.due && displayProps.timeblock && (
              <DueChip todo={todo} showDue={false} showTimeblock={true} />
            )}
            {todo.status === 'handed_over' && todo.taskId && (
              <Link
                to="/$slug/tasks/$id"
                params={{ slug, id: todo.taskId }}
                data-testid="todo-handed-over"
                className={cn('inline-flex min-w-0 max-w-full items-center gap-1 min-h-6 text-xs text-link hover:underline', PHONE_TARGET)}
              >
                <Badge variant="secondary">{t('handedOver')}</Badge>
                <span className="truncate">{t('openTask')}</span>
              </Link>
            )}
            {view === 'done' && todo.doneAt && <span className="text-xs text-subtle-foreground">{t('doneOn', { at: f.dateTime(todo.doneAt) })}</span>}
          </div>
        </div>
        {displayProps.due && (
          <div role="cell" className="px-2 py-1.5 whitespace-nowrap">
            <div className="flex items-center gap-1">
              {todo.dueOn ? (
                <DueChip todo={todo} showDue={true} showTimeblock={displayProps.timeblock} />
              ) : (
                <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
              )}
              {writer && todo.status === 'open' && (
                <MyWorkInlineDuePopover
                  todoTitle={todo.title}
                  dueOn={todo.dueOn}
                  today={today}
                  tomorrow={tomorrow}
                  thisWeekend={thisWeekend}
                  nextMonday={nextMon}
                  locale={locale}
                  open={isEditingDue}
                  onOpenChange={(open) => {
                    if (open) setInlineDeadlineId(null);
                    setInlineDueId(open ? todo.id : null);
                  }}
                  pending={isRowLocked}
                  onSelectDueOn={(nextDueOn) => handleInlineDueChange(todo.id, nextDueOn)}
                />
              )}
            </div>
          </div>
        )}
        {displayProps.deadline && (
          <div role="cell" className={cn(deadlineCellVis, 'px-2 py-1.5 whitespace-nowrap')}>
            <div className="flex items-center gap-1">
              {todo.deadlineDate ? (
                <DeadlineChip deadlineDate={todo.deadlineDate} today={today} />
              ) : (
                <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
              )}
              {writer && todo.status === 'open' && (
                <Popover
                  open={isEditingDeadline}
                  onOpenChange={(open) => {
                    if (open) setInlineDueId(null);
                    setInlineDeadlineId(open ? todo.id : null);
                  }}
                >
                  <PopoverTrigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={isRowLocked}
                        aria-label={t('deadlineFor', { title: todo.title })}
                        data-testid="todo-inline-deadline-trigger"
                        className="text-muted-foreground opacity-70 hover:opacity-100 max-md:min-h-11 max-md:min-w-11"
                      />
                    }
                  >
                    <ProjectIcon name="flag" className="size-3.5" />
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-2" align="end">
                    <div className="flex items-center gap-1">
                      <DateInput
                        value={todo.deadlineDate ?? ''}
                        disabled={isRowLocked}
                        onChange={(next) => {
                          if (isRowLocked) return;
                          quickUpdate.mutate({ todoId: todo.id, deadlineDate: next || null });
                        }}
                        aria-label={t('deadlineFor', { title: todo.title })}
                        className="w-36"
                      />
                      {todo.deadlineDate && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          disabled={isRowLocked}
                          aria-label={t('deadlineClear')}
                          onClick={() => !isRowLocked && quickUpdate.mutate({ todoId: todo.id, deadlineDate: null })}
                          className="max-md:min-h-11 max-md:min-w-11"
                        >
                          <ProjectIcon name="trash" className="size-3" />
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={common('close')}
                        onClick={() => setInlineDeadlineId(null)}
                        className="max-md:min-h-11 max-md:min-w-11"
                      >
                        <ProjectIcon name="remove" className="size-3" />
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
            </div>
          </div>
        )}
        {showListCol && (
          <div role="cell" className={cn(listCellVis, 'px-2 py-1.5 whitespace-nowrap')}>
            {view === 'upcoming' && todo.status === 'open' ? (
              <div className="flex items-center gap-1" data-testid="todo-upcoming-move">
                {todo.dueOn && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={isRowLocked}
                      aria-label={t('upcoming.prevDay', { title: todo.title })}
                      onClick={() => !isRowLocked && reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, -1) })}
                      data-testid="todo-move-prev-day"
                    >
                      ‹
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={isRowLocked}
                      aria-label={t('upcoming.nextDay', { title: todo.title })}
                      onClick={() => !isRowLocked && reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, 1) })}
                      data-testid="todo-move-next-day"
                    >
                      ›
                    </Button>
                  </>
                )}
                <NativeSelect
                  aria-label={t('upcoming.moveDateLabel', { title: todo.title })}
                  size="sm"
                  value=""
                  disabled={isRowLocked}
                  onChange={(e) => {
                    if (isRowLocked) return;
                    const value = e.target.value;
                    if (!value) return;
                    if (value === '__pick__') {
                      setReschedulePrompt({ todoIds: [todo.id], bulk: false, dueOn: todo.dueOn ?? tomorrow });
                      return;
                    }
                    reschedule.mutate({ todoIds: [todo.id], dueOn: value });
                  }}
                  className="w-24 min-w-0 text-xs"
                  data-testid="todo-move-date-select"
                >
                  <NativeSelectOption value="">{t('upcoming.moveDatePlaceholder')}</NativeSelectOption>
                  {quickMoveDays.map((day) => (
                    <NativeSelectOption key={day} value={day}>
                      {dayBucketHeading(day)}
                    </NativeSelectOption>
                  ))}
                  <NativeSelectOption value="__pick__">{t('upcoming.pickOtherDate')}</NativeSelectOption>
                </NativeSelect>
              </div>
            ) : todoList ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="todo-list-badge"
                onClick={() => {
                  setListFilter(todoList.id);
                  setSelected(null);
                }}
                className="h-auto gap-1.5 rounded-full px-1.5 py-0.5 text-xs text-subtle-foreground hover:text-foreground"
              >
                <span className={cn('size-2 rounded-full', LIST_COLOR_DOT[todoList.color ?? 'slate'])} aria-hidden="true" />
                <span className="max-w-28 truncate">{todoList.name}</span>
              </Button>
            ) : (
              <span className="text-xs text-subtle-foreground">{t('listInbox')}</span>
            )}
          </div>
        )}
        {showActionsCol && (
          <div role="cell" className="px-3 pb-2 max-md:col-span-full md:px-2 md:py-1.5">
            {renderTodoActionButtons(todo, group, 'table')}
          </div>
        )}
      </div>,
    ];
  };

  const renderTaskListRow = (task: MyWorkTask) => (
    <TaskRow
      key={task.id}
      task={task}
      slug={slug}
      chart={chart.data}
      projectsActive={projectsActive}
      properties={displayProps}
      selected={visibleSelected === task.id}
      focusActive={focusSession?.targetKind === 'task' && focusSession.targetId === task.id}
      onStartFocus={
        view === 'open'
          ? () =>
              startFocusForTarget({
                targetKind: 'task',
                targetId: task.id,
                projectId: projectsActive ? (task.project?.id ?? null) : null,
                title: taskTitleText(task),
              })
          : undefined
      }
    />
  );

  const renderTaskTableRow = (task: MyWorkTask) => (
    <TaskTableRow
      key={task.id}
      task={task}
      slug={slug}
      chart={chart.data}
      projectsActive={projectsActive}
      properties={displayProps}
      showListCol={showListCol}
      showActionsCol={showActionsCol}
      deadlineCellVis={deadlineCellVis}
      listCellVis={listCellVis}
      tableGridClass={tableGridClass}
      selected={visibleSelected === task.id}
      focusActive={focusSession?.targetKind === 'task' && focusSession.targetId === task.id}
      onStartFocus={
        view === 'open'
          ? () =>
              startFocusForTarget({
                targetKind: 'task',
                targetId: task.id,
                projectId: projectsActive ? (task.project?.id ?? null) : null,
                title: taskTitleText(task),
              })
          : undefined
      }
    />
  );

  const renderListItems = (groupTodosList: readonly TodoSummary[], groupTasksList: readonly MyWorkTask[] = []) => (
    <ul className="ludy-cv-group divide-y divide-border/60" data-testid="my-work-list">
      {groupTodosList.map((todo) => row(todo, groupTodosList))}
      {groupTasksList.map(renderTaskListRow)}
    </ul>
  );

  const tableHeaderRowgroup = (
    <div
      role="rowgroup"
      data-testid="my-work-table-header"
      className="max-md:sr-only md:sticky md:top-0 md:z-10 md:border-b md:border-border md:bg-background/95 md:backdrop-blur-xs"
    >
      <div
        role="row"
        className={cn(tableGridClass, 'text-left text-xs font-medium text-subtle-foreground')}
      >
        <div role="columnheader" className="px-3 py-2 font-medium">{t('table.colTask')}</div>
        {displayProps.due && (
          <div role="columnheader" className="px-2 py-2 font-medium whitespace-nowrap">{t('table.colDueOn')}</div>
        )}
        {displayProps.deadline && (
          <div role="columnheader" className={cn(deadlineCellVis, 'px-2 py-2 font-medium whitespace-nowrap')}>{t('table.colDeadline')}</div>
        )}
        {showListCol && (
          <div role="columnheader" className={cn(listCellVis, 'px-2 py-2 font-medium whitespace-nowrap')}>{t('table.colList')}</div>
        )}
        {showActionsCol && (
          <div role="columnheader" className="px-2 py-2 text-right font-medium whitespace-nowrap">{t('table.colActions')}</div>
        )}
      </div>
    </div>
  );

  const renderInlineDayQuickAdd = (bucketDay: string, hasItems = true) => {
    if (!writer) return null;
    if (inlineAddDay === bucketDay) {
      return (
        <div
          className={cn(hasItems && 'border-t border-border/60', 'p-3')}
          data-testid={`day-bucket-quick-add-form-${bucketDay}`}
        >
          <TodoQuickAddBar
            listId={activeList ? activeList.id : null}
            defaultDueOn={bucketDay}
            lists={personalLists}
            ariaLabel={t('inlineAdd.placeholderForDay', { day: f.date(bucketDay) })}
            placeholder={t('inlineAdd.placeholderForDay', { day: f.date(bucketDay) })}
            autoFocus
            showInlineSubmit={false}
            showHint={false}
            testIdPrefix={`day-${bucketDay}`}
            onCreated={(_title, meta) => {
              if (meta.cleared) setInlineAddDay(null);
            }}
          />
        </div>
      );
    }
    if (!hasItems) return null;
    return (
      <div className="border-t border-border/60 px-2 py-1">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`day-bucket-quick-add-trigger-${bucketDay}`}
          onClick={() => setInlineAddDay(bucketDay)}
          className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
        >
          <ProjectIcon name="plus" className="size-3.5" />
          {t('inlineAdd.button')}
        </Button>
      </div>
    );
  };

  const smartFilterCreate = useMutation({
    mutationFn: (value: SmartFilterFormValue) =>
      client.notes.todos.filters.create({
        name: value.name,
        icon: null,
        color: value.color,
        pinned: value.pinned,
        criteria: value.criteria,
      }),
    onSuccess: (created) => {
      setSmartFilterDialog(null);
      setActiveSmartFilter({ kind: 'saved', id: created.filterId });
      toast(t('smartFilters.createdToast'), 'success');
    },
    onSettled: refresh,
  });

  const smartFilterUpdate = useMutation({
    mutationFn: (v: { filterId: string; revision: number; icon: string | null; value: SmartFilterFormValue }) =>
      client.notes.todos.filters.update({
        filterId: v.filterId,
        revision: v.revision,
        name: v.value.name,
        icon: v.icon,
        color: v.value.color,
        pinned: v.value.pinned,
        criteria: v.value.criteria,
      }),
    onSuccess: () => {
      setSmartFilterDialog(null);
      toast(t('smartFilters.updatedToast'), 'success');
    },
    onSettled: refresh,
  });

  const smartFilterDelete = useMutation({
    mutationFn: (filterId: string) => client.notes.todos.filters.delete({ filterId }),
    onSuccess: (_res, filterId) => {
      setSmartFilterDialog(null);
      setActiveSmartFilter((cur) => (cur?.kind === 'saved' && cur.id === filterId ? null : cur));
      toast(t('smartFilters.deletedToast'), 'success');
    },
    onSettled: refresh,
  });

  const hasFilters =
    tagFilter !== '' || priorityFilter !== null || effectiveProjectFilter !== '' || searchQuery.trim() !== '' || activeSmartFilter !== null;
  const clearFilters = () => {
    setTagFilter('');
    setPriorityFilter(null);
    setProjectFilter('');
    setSearchQuery('');
    setActiveSmartFilter(null);
    setSelected(null);
  };
  const toggleGroupCollapsed = (groupId: string) => {
    setCollapsedGroups((cur) => ({ ...cur, [groupId]: !cur[groupId] }));
  };

  const displayGroupLabel = (group: MyWorkDisplayGroup): string => {
    if (group.kind === 'due' && group.dueGroup) return t(`groups.${group.dueGroup}`);
    if (group.kind === 'priority' && group.priority) return t(`priorities.p${group.priority}`);
    if (group.kind === 'inbox') return t('listInbox');
    if (group.kind === 'list' || group.kind === 'project') return group.label ?? '';
    if (group.kind === 'team') return t('teamTask');
    return t('display.allGroup');
  };

  const upcomingHasAnyItems =
    upcoming !== null &&
    (upcoming.overdueTodos.length > 0 || upcoming.overdueTasks.length > 0 || upcoming.days.some((d) => d.todos.length > 0 || d.tasks.length > 0));

  const openCreateSmartFilterDialog = () => {
    smartFilterCreate.reset();
    smartFilterUpdate.reset();
    smartFilterDelete.reset();
    setSmartFilterDialog({
      mode: 'create',
      filter: null,
      initialCriteria: buildCriteriaFromCurrentFilters({
        priorityFilter,
        tagFilter,
        listFilter: effectiveListFilter,
        projectFilter: effectiveProjectFilter,
        searchQuery,
      }),
    });
  };

  const openEditSmartFilterDialog = (item: TodoFilterSummary) => {
    smartFilterCreate.reset();
    smartFilterUpdate.reset();
    smartFilterDelete.reset();
    setSmartFilterDialog({ mode: 'edit', filter: item });
  };

  const togglePinSmartFilter = (item: TodoFilterSummary) => {
    smartFilterUpdate.mutate({
      filterId: item.id,
      revision: item.revision,
      icon: item.icon,
      value: {
        name: item.name,
        color: item.color,
        pinned: !item.pinned,
        criteria: item.criteria,
      },
    });
  };

  const visibleCount =
    view === 'open'
      ? activeList
        ? visibleSectionGroups.reduce((sum, s) => sum + s.items.length, 0)
        : visibleGroups.reduce((sum, g) => sum + g.items.length + g.tasks.length, 0)
      : view === 'upcoming' && upcoming
        ? upcoming.overdueTodos.length +
          upcoming.overdueTasks.length +
          upcoming.days.reduce((sum, d) => sum + d.todos.length + d.tasks.length, 0)
        : view === 'calendar'
          ? filtered.todos.length + filtered.tasks.length
          : filtered.todos.length;

  return (
    <div
      className={cn(
        'space-y-3 px-4 pt-4 pb-6 md:px-6 md:pt-5',
        writer && 'pb-[calc(6rem+env(safe-area-inset-bottom))] md:pb-6',
      )}
      data-testid="my-work-workspace"
    >
      <MyWorkToolbar
        slug={slug}
        today={today}
        view={view}
        onViewChange={(next) => {
          setView(next);
          setSelected(null);
          setEditing(null);
          setPendingOpenOptimisticId(null);
        }}
        layoutMode={layoutMode}
        onLayoutModeChange={setLayoutMode}
        splitCalendarOpen={splitCalendarOpen}
        onToggleSplitCalendar={() => setSplitCalendarOpen(!splitCalendarOpen)}
        displayPrefs={displayPrefs}
        onDisplayPrefsChange={updateDisplayPrefs}
        onResetDisplayPrefs={resetDisplayPrefs}
        displayOpen={displayOpen}
        onDisplayOpenChange={setDisplayOpen}
        onOpenShortcuts={() => setShortcutsOpen(true)}
        focusActive={focusSession !== null}
        focusCountdown={focusCountdownText}
        onStartFocus={handleToolbarFocusClick}
        vyOpen={vyOpen}
        onToggleVy={() => setVyOpen((v) => !v)}
        vyTriggerRef={vyTriggerRef}
        onOpenShutdown={() => setShutdownOpen(true)}
        writer={writer}
        onOpenFeedDialog={() => setFeedDialogOpen(true)}
        onOpenImportDialog={() => setImportOpen(true)}
        visibleCount={visibleCount}
        activeList={activeList}
        effectiveListFilter={effectiveListFilter}
        onSelectListFilter={(nextList) => {
          setListFilter(nextList);
          setSelected(null);
          setEditing(null);
          setPendingOpenOptimisticId(null);
        }}
        personalLists={personalLists}
        inboxCount={listsQuery.data?.inboxCount}
        onCreateList={() => setListDialog({ mode: 'create', list: null })}
        onEditList={(item) => setListDialog({ mode: 'edit', list: item })}
        searchQuery={searchQuery}
        onSearchQueryChange={(next) => {
          setSearchQuery(next);
          setSelected(null);
        }}
        searchInputRef={searchInputRef}
        calendarMode={calendarMode}
        onCalendarModeChange={setCalendarMode}
        calendarAnchor={calendarAnchor}
        onCalendarAnchorChange={setCalendarAnchor}
        horizon={horizon}
        onHorizonChange={setHorizon}
        priorityFilter={priorityFilter}
        onPriorityFilterChange={(next) => {
          setPriorityFilter(next);
          setSelected(null);
        }}
        projectsActive={projectsActive}
        projectOptions={projectOptions}
        effectiveProjectFilter={effectiveProjectFilter}
        onProjectFilterChange={(next) => {
          setProjectFilter(next);
          setSelected(null);
          setEditing(null);
          setPendingOpenOptimisticId(null);
        }}
        hasFilters={hasFilters}
        onClearFilters={clearFilters}
        tagChips={tagChips}
        tagFilter={tagFilter}
        onToggleTagFilter={(tag) => {
          setTagFilter((current) => (current === tag ? '' : tag));
          setSelected(null);
        }}
        onClearTagFilter={() => setTagFilter('')}
        weeklyStreak={weeklyStreak}
        savedSmartFilters={savedSmartFilters}
        activeSmartFilter={activeSmartFilter}
        onSelectSmartFilter={(next) => {
          setActiveSmartFilter(next);
          setSelected(null);
        }}
        smartFilterPending={smartFilterCreate.isPending || smartFilterUpdate.isPending || smartFilterDelete.isPending}
        onOpenCreateSmartFilter={openCreateSmartFilterDialog}
        onOpenEditSmartFilter={openEditSmartFilterDialog}
        onTogglePinSmartFilter={togglePinSmartFilter}
      />
      {vyOpen && (
        <Suspense fallback={null}>
          <LazyMyWorkVyPlannerPanel
            slug={slug}
            open={vyOpen}
            viewerTz={viewerTz}
            triggerRef={vyTriggerRef}
            onClose={() => setVyOpen(false)}
          />
        </Suspense>
      )}
      {writer && shutdownOpen && (
        <Suspense fallback={null}>
          <LazyMyWorkShutdownModal
            slug={slug}
            open={shutdownOpen}
            onOpenChange={setShutdownOpen}
            viewerTz={viewerTz}
            weeklyStreak={weeklyStreak}
            today={today}
          />
        </Suspense>
      )}
      <div className={cn('min-w-0', showSplitCalendar ? 'grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-start' : '')}>
        <div className="min-w-0 space-y-3">
          <TodoQuickAddBar
            inputRef={quickAdd}
            listId={activeList ? activeList.id : null}
            lists={personalLists}
            {...(activeList
              ? {
                  ariaLabel: t('quickAddInList', { name: activeList.name }),
                  placeholder: t('quickAddInList', { name: activeList.name }),
                }
              : {})}
          />
          {needsWork && effectiveListFilter === 'all' && work.data?.noSeatHint && (
            <Alert className="border-border bg-muted/35" data-testid="my-work-no-seat-hint">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                <span>{t('noSeatHint')}</span>
                <Link
                  to="/$slug/agents"
                  params={{ slug }}
                  className={cn(
                    'inline-flex min-w-0 max-w-full items-center min-h-6 rounded font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    PHONE_TARGET,
                  )}
                >
                  <span className="truncate">{t('openOrgChart')}</span>
                </Link>
              </AlertDescription>
            </Alert>
          )}
          {notesInstalled() && role !== 'viewer' && (
            <MyOnboardingSopCard slug={slug} role={role} />
          )}
          {view === 'upcoming' && (
            <MyWorkDayStrip
              today={today}
              weekAnchor={weekAnchor}
              selectedDay={selectedDayFilter}
              countsByDay={dayStripCounts}
              locale={locale}
              onWeekAnchorChange={(nextWeek) => {
                setWeekAnchor(nextWeek);
                setSplitRailAnchor(null);
              }}
              onSelectDay={(day) => {
                setSplitRailAnchor(null);
                setSelectedDayFilter((cur) => (cur === day ? null : day));
                if (typeof document !== 'undefined') {
                  document.querySelector(`[data-testid="upcoming-day-${day}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                }
              }}
              onTodayClick={() => {
                setWeekAnchor(today);
                setSplitRailAnchor(null);
                setSelectedDayFilter(null);
                if (typeof document !== 'undefined') {
                  document.querySelector(`[data-testid="upcoming-day-${today}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                }
              }}
            />
          )}
          {selectedDayFilter && view === 'open' && (
            <div className="flex items-center justify-between gap-2 text-xs text-subtle-foreground" data-testid="day-strip-active-filter">
              <span>{dayBucketHeading(selectedDayFilter)}</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => setSelectedDayFilter(null)}
                data-testid="day-strip-clear-filter"
                className="max-md:min-h-11"
              >
                {t('dayStrip.clearDayFilter')}
              </Button>
            </div>
          )}
          {list.isPending || (view === 'calendar' && calendarQuery.isPending) ? (
            <ListSkeleton />
          ) : list.error || (view === 'calendar' && calendarQuery.error) ? (
            <ErrorText>{errorMessage(list.error ?? calendarQuery.error)}</ErrorText>
          ) : view === 'calendar' ? (
            <div className={cn('space-y-4 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')} data-testid="my-work-calendar-view">
              <Suspense fallback={null}>
                <LazyMyWorkCalendarSyncBar
                  slug={slug}
                  connections={externalConnections}
                  feed={personalTodoFeed}
                  loading={syncStatusLoading}
                  writer={writer}
                  onOpenFeedDialog={() => setFeedDialogOpen(true)}
                />
              </Suspense>
              <Suspense fallback={<ListSkeleton rows={4} />}>
                <LazyMyWorkTimeboxCalendar
                slug={slug}
                locale={locale}
                timeZone={viewerTz}
                today={today}
                calendarMode={calendarMode}
                calendarAnchor={calendarAnchor}
                days={calendarRange.days}
                rangeLabel={
                  calendarMode === 'day'
                    ? t('calendar.rangeDayLabel', { day: f.date(calendarAnchor) })
                    : t('calendar.rangeWeekLabel', {
                        from: f.date(calendarRange.days[0] ?? calendarAnchor),
                        to: f.date(calendarRange.days[calendarRange.days.length - 1] ?? calendarAnchor),
                      })
                }
                itemsByDay={calendarItemsByDay}
                unscheduledTodos={unscheduledTodos}
                teamTasks={filtered.tasks}
                workingHours={calendarQuery.data?.hours}
                writer={writer}
                projectsActive={projectsActive}
                timeblockPending={timeblockMutation.isPending || focusBlockMutation.isPending || isListTransitioning}
                untimeblockPending={untimeblockMutation.isPending || isListTransitioning}
                creatingMeetingPrepId={creatingMeetingPrepId}
                onTimeblockTodo={(v) =>
                  !isListTransitioning && !isOptimisticTodoId(v.todoId) && timeblockMutation.mutate(v)
                }
                onUntimeblockTodo={(v) =>
                  !isListTransitioning && !isOptimisticTodoId(v.todoId) && untimeblockMutation.mutate(v)
                }
                onCreateTimeblockedTodo={(v) => !isListTransitioning && focusBlockMutation.mutate(v)}
                onOpenEditTimeblock={(todo, fallbackDay, fallbackTime) => {
                  if (isListTransitioning || isOptimisticTodoId(todo.id)) return;
                  timeblockMutation.reset();
                  untimeblockMutation.reset();
                  setTimeblockPrompt({
                    todo,
                    dueOn: todo.dueOn ?? fallbackDay,
                    dueTime: todo.dueTime ?? fallbackTime,
                    durationMinutes: todo.durationMinutes ?? 30,
                  });
                }}
                onScheduleTeamTask={(item) => {
                  if (isListTransitioning) return;
                  openTeamTaskFocusBlock(item);
                }}
                onOpenMeetingPrep={(item) => {
                  if (isListTransitioning) return;
                  meetingPrepMutation.mutate(item);
                }}
                onOpenVyPlanner={() => setVyOpen(true)}
                onNoFreeSlot={() => toast(t('calendar.noFreeSlotToast'), 'error')}
              />
              </Suspense>
            </div>
          ) : view === 'upcoming' && upcoming ? (
            !upcomingHasAnyItems ? (
              <Empty
                title={hasFilters ? t('emptyFiltered') : t('upcoming.emptyUpcoming', { days: String(horizon) })}
                hint={hasFilters ? t('emptyFilteredHint') : t('upcoming.emptyUpcomingHint')}
                action={
                  hasFilters ? (
                    <Button type="button" size="sm" variant="outline" onClick={clearFilters}>
                      {t('clearFilters')}
                    </Button>
                  ) : undefined
                }
              />
            ) : (
              layoutMode === 'table' ? (
                <div className={cn('space-y-2 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')} data-testid="my-work-upcoming-agenda">
                  <div
                    role="table"
                    aria-label={t('title')}
                    className="w-full border-y border-border/70 text-sm"
                    data-testid="my-work-table"
                  >
                    {tableHeaderRowgroup}
                    {(upcoming.overdueTodos.length > 0 || upcoming.overdueTasks.length > 0) && (
                      <div
                        role="rowgroup"
                        aria-labelledby="upcoming-group-overdue"
                        data-testid="upcoming-group-overdue"
                        className="ludy-cv-group border-t border-border/70 first:border-t-0"
                      >
                        <div role="row" className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-3 py-1.5">
                          <div role="rowheader" className="flex min-w-0 items-center gap-1.5">
                            <h2 id="upcoming-group-overdue" className="text-xs font-semibold tracking-wide text-destructive">
                              {t('groups.overdue')}{' '}
                              <span className="text-subtle-foreground tabular-nums">
                                ({upcoming.overdueTodos.length + upcoming.overdueTasks.length})
                              </span>
                            </h2>
                          </div>
                          {upcoming.overdueTodos.length > 0 && (
                            <div role="cell">
                              <OverdueReschedulePopover
                                today={today}
                                tomorrow={tomorrow}
                                thisWeekend={thisWeekend}
                                nextMonday={nextMon}
                                locale={locale}
                                pending={isListTransitioning || reschedule.isPending || !hasPersistedTodo(upcoming.overdueTodos)}
                                onRescheduleTo={(dueOn) => startBulkReschedule(upcoming.overdueTodos, dueOn)}
                                onPickDate={() => openBulkReschedulePrompt(upcoming.overdueTodos)}
                              />
                            </div>
                          )}
                        </div>
                        {upcoming.overdueTodos.flatMap((todo) => tableRowsForTodo(todo, upcoming.overdueTodos))}
                        {upcoming.overdueTasks.map(renderTaskTableRow)}
                      </div>
                    )}
                    {upcoming.days.map((bucket) => {
                      const count = bucket.todos.length + bucket.tasks.length;
                      const isDropTarget = dropDay === bucket.date;
                      return (
                        <div
                          role="rowgroup"
                          key={bucket.date}
                          aria-labelledby={`upcoming-day-${bucket.date}`}
                          data-testid={`upcoming-day-${bucket.date}`}
                          data-drop-date={bucket.date}
                          onDragOver={(e) => {
                            if (!draggedTodoId && !draggedTodoIdRef.current) return;
                            e.preventDefault();
                            e.dataTransfer.dropEffect = 'move';
                            if (dropDay !== bucket.date) setDropDay(bucket.date);
                          }}
                          onDragLeave={(e) => {
                            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                              setDropDay((cur) => (cur === bucket.date ? null : cur));
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const id = e.dataTransfer.getData(TODO_DRAG_MIME) || draggedTodoIdRef.current || draggedTodoId;
                            draggedTodoIdRef.current = null;
                            setDropDay(null);
                            setDraggedTodoId(null);
                            if (!id || isListTransitioning || isOptimisticTodoId(id)) return;
                            const draggedItem = filtered.todos.find((x) => x.id === id);
                            if (!draggedItem || draggedItem.dueOn === bucket.date) return;
                            reschedule.mutate({ todoIds: [id], dueOn: bucket.date });
                          }}
                          className={cn(
                            'ludy-cv-group border-t border-border/70 first:border-t-0 motion-safe:transition-colors',
                            isDropTarget && 'bg-primary/5 ring-2 ring-primary/50 ring-inset',
                          )}
                        >
                          <div role="row" className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-3 py-1.5">
                            <div role="rowheader" className="flex min-w-0 items-center gap-1.5">
                              <h2 id={`upcoming-day-${bucket.date}`} className="text-xs font-semibold text-foreground">
                                {dayBucketHeading(bucket.date)}{' '}
                                <span className="text-subtle-foreground tabular-nums">({count})</span>
                              </h2>
                            </div>
                            {isDropTarget && (
                              <div role="cell">
                                <Badge variant="secondary" data-testid="upcoming-drop-indicator">
                                  {t('upcoming.dropHere')}
                                </Badge>
                              </div>
                            )}
                          </div>
                          {count === 0 ? (
                            inlineAddDay !== bucket.date && (
                              <div role="row">
                                <div role="cell" className="col-span-full">
                                  <div className="flex items-center justify-between gap-2 px-3 py-1">
                                    <p className="text-xs text-subtle-foreground">{t('upcoming.emptyDay')}</p>
                                    {writer && (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="xs"
                                        data-testid={`day-bucket-quick-add-trigger-${bucket.date}`}
                                        onClick={() => setInlineAddDay(bucket.date)}
                                        className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
                                      >
                                        <ProjectIcon name="plus" className="size-3.5" />
                                        {t('inlineAdd.button')}
                                      </Button>
                                    )}
                                  </div>
                                </div>
                              </div>
                            )
                          ) : (
                            <>
                              {bucket.todos.flatMap((todo) => tableRowsForTodo(todo, bucket.todos))}
                              {bucket.tasks.map(renderTaskTableRow)}
                            </>
                          )}
                          {writer && (count > 0 || inlineAddDay === bucket.date) && (
                            <div role="row">
                              <div role="cell" className="col-span-full">
                                {renderInlineDayQuickAdd(bucket.date, count > 0)}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className={cn('space-y-4 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')} data-testid="my-work-upcoming-agenda">
                  {(upcoming.overdueTodos.length > 0 || upcoming.overdueTasks.length > 0) && (
                    <section
                      aria-labelledby="upcoming-group-overdue"
                      data-testid="upcoming-group-overdue"
                      className="ludy-cv-group space-y-1.5 border-t border-border/70 pt-3 first:border-t-0 first:pt-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                        <h2 id="upcoming-group-overdue" className="text-xs font-semibold tracking-wide text-destructive">
                          {t('groups.overdue')} <span className="text-subtle-foreground tabular-nums">({upcoming.overdueTodos.length + upcoming.overdueTasks.length})</span>
                        </h2>
                        {upcoming.overdueTodos.length > 0 && (
                          <OverdueReschedulePopover
                            today={today}
                            tomorrow={tomorrow}
                            thisWeekend={thisWeekend}
                            nextMonday={nextMon}
                            locale={locale}
                            pending={isListTransitioning || reschedule.isPending || !hasPersistedTodo(upcoming.overdueTodos)}
                            onRescheduleTo={(dueOn) => startBulkReschedule(upcoming.overdueTodos, dueOn)}
                            onPickDate={() => openBulkReschedulePrompt(upcoming.overdueTodos)}
                          />
                        )}
                      </div>
                      {renderListItems(upcoming.overdueTodos, upcoming.overdueTasks)}
                    </section>
                  )}
                  {upcoming.days.map((bucket) => {
                    const count = bucket.todos.length + bucket.tasks.length;
                    const isDropTarget = dropDay === bucket.date;
                    return (
                      <section
                        key={bucket.date}
                        aria-labelledby={`upcoming-day-${bucket.date}`}
                        data-testid={`upcoming-day-${bucket.date}`}
                        data-drop-date={bucket.date}
                        onDragOver={(e) => {
                          if (!draggedTodoId && !draggedTodoIdRef.current) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dropDay !== bucket.date) setDropDay(bucket.date);
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            setDropDay((cur) => (cur === bucket.date ? null : cur));
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const id = e.dataTransfer.getData(TODO_DRAG_MIME) || draggedTodoIdRef.current || draggedTodoId;
                          draggedTodoIdRef.current = null;
                          setDropDay(null);
                          setDraggedTodoId(null);
                          if (!id || isListTransitioning || isOptimisticTodoId(id)) return;
                          const draggedItem = filtered.todos.find((x) => x.id === id);
                          if (!draggedItem || draggedItem.dueOn === bucket.date) return;
                          reschedule.mutate({ todoIds: [id], dueOn: bucket.date });
                        }}
                        className={cn(
                          'ludy-cv-group space-y-1.5 border-t border-border/70 pt-3 first:border-t-0 first:pt-0 motion-safe:transition-colors',
                          isDropTarget && 'bg-primary/5 ring-2 ring-primary/50 ring-inset',
                        )}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                          <h2 id={`upcoming-day-${bucket.date}`} className="text-xs font-semibold text-foreground">
                            {dayBucketHeading(bucket.date)} <span className="text-subtle-foreground tabular-nums">({count})</span>
                          </h2>
                          {isDropTarget && (
                            <Badge variant="secondary" data-testid="upcoming-drop-indicator">
                              {t('upcoming.dropHere')}
                            </Badge>
                          )}
                        </div>
                        {count === 0 ? (
                          inlineAddDay !== bucket.date && (
                            <div className="flex items-center justify-between gap-2 px-3 py-1">
                              <p className="text-xs text-subtle-foreground">{t('upcoming.emptyDay')}</p>
                              {writer && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  data-testid={`day-bucket-quick-add-trigger-${bucket.date}`}
                                  onClick={() => setInlineAddDay(bucket.date)}
                                  className="h-7 gap-1 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
                                >
                                  <ProjectIcon name="plus" className="size-3.5" />
                                  {t('inlineAdd.button')}
                                </Button>
                              )}
                            </div>
                          )
                        ) : (
                          renderListItems(bucket.todos, bucket.tasks)
                        )}
                        {(count > 0 || inlineAddDay === bucket.date) && renderInlineDayQuickAdd(bucket.date, count > 0)}
                      </section>
                    );
                  })}
                </div>
              )
            )
          ) : activeList && view === 'open' ? (
            visibleSectionGroups.every((s) => s.items.length === 0) && (activeList.sections.length === 0 || selectedDayFilter !== null) ? (
              <Empty
                title={hasFilters || selectedDayFilter ? t('emptyFiltered') : t('emptyList')}
                hint={hasFilters || selectedDayFilter ? t('emptyFilteredHint') : t('emptyListHint')}
                action={
                  hasFilters || selectedDayFilter ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        clearFilters();
                        setSelectedDayFilter(null);
                      }}
                    >
                      {t('clearFilters')}
                    </Button>
                  ) : undefined
                }
              />
            ) : layoutMode === 'table' ? (
              <div
                role="table"
                aria-label={t('title')}
                className={cn('w-full border-y border-border/70 text-sm transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}
                data-testid="my-work-table"
              >
                {tableHeaderRowgroup}
                {visibleSectionGroups.map((sec) => (
                  <div
                    role="rowgroup"
                    key={sec.id ?? 'unsectioned'}
                    aria-labelledby={sec.id ? `todo-section-${sec.id}` : undefined}
                    data-testid={sec.id ? `todo-section-${sec.id}` : 'todo-section-unsectioned'}
                    className="ludy-cv-group border-t border-border/70 first:border-t-0"
                  >
                    {(sec.name !== null || activeList.sections.length > 0) && (
                      <div role="row" className="bg-muted/20 px-3 py-1.5">
                        <div role="rowheader">
                          <h2 id={sec.id ? `todo-section-${sec.id}` : undefined} className="text-xs font-semibold text-foreground">
                            {sec.name ?? t('unsectioned')}{' '}
                            <span className="text-subtle-foreground tabular-nums">({sec.items.length})</span>
                          </h2>
                        </div>
                      </div>
                    )}
                    {sec.items.flatMap((todo) => tableRowsForTodo(todo, sec.items))}
                    {sec.id !== null && (
                      <div role="row" className={cn(sec.items.length > 0 && 'border-t border-border/60')}>
                        <div role="cell" className="col-span-full p-2.5">
                          <TodoQuickAddBar
                            listId={activeList.id}
                            sectionId={sec.id}
                            lists={personalLists}
                            ariaLabel={t('quickAddInSection', { name: sec.name ?? '' })}
                            placeholder={t('quickAddInSection', { name: sec.name ?? '' })}
                            showInlineSubmit={false}
                            showHint={false}
                            testIdPrefix={`section-${sec.id}`}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className={cn('space-y-4 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}>
                {visibleSectionGroups.map((sec) => (
                  <section
                    key={sec.id ?? 'unsectioned'}
                    aria-labelledby={sec.id ? `todo-section-${sec.id}` : undefined}
                    data-testid={sec.id ? `todo-section-${sec.id}` : 'todo-section-unsectioned'}
                    className="ludy-cv-group space-y-1.5 border-t border-border/70 pt-3 first:border-t-0 first:pt-0"
                  >
                    {(sec.name !== null || activeList.sections.length > 0) && (
                      <h2 id={sec.id ? `todo-section-${sec.id}` : undefined} className="px-1 text-xs font-semibold text-foreground">
                        {sec.name ?? t('unsectioned')}{' '}
                        <span className="text-subtle-foreground tabular-nums">({sec.items.length})</span>
                      </h2>
                    )}
                    {sec.items.length > 0 && renderListItems(sec.items)}
                    {sec.id !== null && (
                      <div className={cn('p-2.5', sec.items.length > 0 && 'border-t border-border/60')}>
                        <TodoQuickAddBar
                          listId={activeList.id}
                          sectionId={sec.id}
                          lists={personalLists}
                          ariaLabel={t('quickAddInSection', { name: sec.name ?? '' })}
                          placeholder={t('quickAddInSection', { name: sec.name ?? '' })}
                          showInlineSubmit={false}
                          showHint={false}
                          testIdPrefix={`section-${sec.id}`}
                        />
                      </div>
                    )}
                  </section>
                ))}
              </div>
            )
          ) : (view === 'open' ? visibleGroups.length === 0 : filtered.todos.length === 0 && filtered.tasks.length === 0) ? (
            <Empty
              title={
                view === 'open'
                  ? effectiveProjectFilter
                    ? t('emptyProjectFilter')
                    : hasFilters || selectedDayFilter
                      ? t('emptyFiltered')
                      : t('empty')
                  : hasFilters
                    ? t('emptyFiltered')
                    : view === 'done'
                      ? t('emptyDone')
                      : t('emptyTrash')
              }
              hint={
                view === 'open'
                  ? effectiveProjectFilter
                    ? t('emptyProjectFilterHint')
                    : hasFilters || selectedDayFilter
                      ? t('emptyFilteredHint')
                      : t('emptyHint')
                  : hasFilters
                    ? t('emptyFilteredHint')
                    : undefined
              }
              action={
                hasFilters || selectedDayFilter ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      clearFilters();
                      setSelectedDayFilter(null);
                    }}
                  >
                    {t('clearFilters')}
                  </Button>
                ) : undefined
              }
            />
          ) : view === 'open' ? (
            layoutMode === 'table' ? (
              <div
                role="table"
                aria-label={t('title')}
                className={cn('w-full border-y border-border/70 text-sm transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}
                data-testid="my-work-table"
              >
                {tableHeaderRowgroup}
                {visibleGroups.map((g) => {
                  const isCollapsed = collapsedGroups[g.id] === true;
                  const groupLabel = displayGroupLabel(g);
                  const groupCount = g.items.length + g.tasks.length;
                  const isOverdueDueGroup = g.kind === 'due' && g.dueGroup === 'overdue';
                  const isTodayDueGroup = g.kind === 'due' && g.dueGroup === 'today';
                  return (
                    <div
                      role="rowgroup"
                      key={g.id}
                      aria-labelledby={`todo-group-${g.id}`}
                      data-testid={`todo-group-${g.id}`}
                      className="ludy-cv-group border-t border-border/70 first:border-t-0"
                    >
                      <div role="row" className="flex flex-wrap items-center justify-between gap-2 bg-muted/20 px-3 py-1.5">
                        <div role="rowheader" className="flex min-w-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-expanded={!isCollapsed}
                            aria-label={isCollapsed ? t('groupExpand', { group: groupLabel }) : t('groupCollapse', { group: groupLabel })}
                            data-testid={`todo-group-toggle-${g.id}`}
                            onClick={() => toggleGroupCollapsed(g.id)}
                            className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                          >
                            <svg
                              viewBox="0 0 12 12"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth={1.5}
                              aria-hidden="true"
                              className={cn('size-3 shrink-0 transition-transform motion-reduce:transition-none', isCollapsed && '-rotate-90')}
                            >
                              <path d="M2.5 4.25L6 7.75L9.5 4.25" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </Button>
                          {g.kind === 'list' && (
                            <span
                              className={cn('size-2.5 shrink-0 rounded-full', LIST_COLOR_DOT[g.color ?? 'slate'])}
                              aria-hidden="true"
                            />
                          )}
                          <h2 id={`todo-group-${g.id}`} className={cn('text-xs font-semibold tracking-wide', isOverdueDueGroup ? 'text-destructive' : 'text-foreground')}>
                            {groupLabel}
                          </h2>
                          <span className="text-xs text-subtle-foreground tabular-nums" data-testid={`todo-group-count-${g.id}`}>
                            ({groupCount})
                          </span>
                        </div>
                        {isOverdueDueGroup && g.items.length > 0 && (
                          <div role="cell">
                            <OverdueReschedulePopover
                              today={today}
                              tomorrow={tomorrow}
                              thisWeekend={thisWeekend}
                              nextMonday={nextMon}
                              locale={locale}
                              pending={isListTransitioning || reschedule.isPending || !hasPersistedTodo(g.items)}
                              onRescheduleTo={(dueOn) => startBulkReschedule(g.items, dueOn)}
                              onPickDate={() => openBulkReschedulePrompt(g.items)}
                            />
                          </div>
                        )}
                      </div>
                      {!isCollapsed && (
                        <>
                          {groupCount === 0 ? (
                            <div role="row">
                              <div role="cell" className="col-span-full px-3 py-2.5 text-xs text-subtle-foreground" data-testid={`todo-group-empty-${g.id}`}>
                                {t('display.emptyGroup')}
                              </div>
                            </div>
                          ) : (
                            <>
                              {g.items.flatMap((todo) => tableRowsForTodo(todo, g.items))}
                              {g.tasks.map(renderTaskTableRow)}
                            </>
                          )}
                          {isTodayDueGroup && writer && (
                            <div role="row">
                              <div role="cell" className="col-span-full">
                                {renderInlineDayQuickAdd(today)}
                              </div>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className={cn('space-y-4 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}>
                {visibleGroups.map((g) => {
                  const isCollapsed = collapsedGroups[g.id] === true;
                  const groupLabel = displayGroupLabel(g);
                  const groupCount = g.items.length + g.tasks.length;
                  const isOverdueDueGroup = g.kind === 'due' && g.dueGroup === 'overdue';
                  const isTodayDueGroup = g.kind === 'due' && g.dueGroup === 'today';
                  return (
                    <section
                      key={g.id}
                      aria-labelledby={`todo-group-${g.id}`}
                      data-testid={`todo-group-${g.id}`}
                      className="ludy-cv-group space-y-1.5 border-t border-border/70 pt-3 first:border-t-0 first:pt-0"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-expanded={!isCollapsed}
                            aria-label={isCollapsed ? t('groupExpand', { group: groupLabel }) : t('groupCollapse', { group: groupLabel })}
                            data-testid={`todo-group-toggle-${g.id}`}
                            onClick={() => toggleGroupCollapsed(g.id)}
                            className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                          >
                            <svg
                              viewBox="0 0 12 12"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth={1.5}
                              aria-hidden="true"
                              className={cn('size-3 shrink-0 transition-transform motion-reduce:transition-none', isCollapsed && '-rotate-90')}
                            >
                              <path d="M2.5 4.25L6 7.75L9.5 4.25" strokeLinecap="round" strokeLinejoin="round" />
                            </svg>
                          </Button>
                          {g.kind === 'list' && (
                            <span
                              className={cn('size-2.5 shrink-0 rounded-full', LIST_COLOR_DOT[g.color ?? 'slate'])}
                              aria-hidden="true"
                            />
                          )}
                          <h2 id={`todo-group-${g.id}`} className={cn('text-xs font-semibold tracking-wide', isOverdueDueGroup ? 'text-destructive' : 'text-foreground')}>
                            {groupLabel}
                          </h2>
                          <span className="text-xs text-subtle-foreground tabular-nums" data-testid={`todo-group-count-${g.id}`}>
                            ({groupCount})
                          </span>
                        </div>
                        {isOverdueDueGroup && g.items.length > 0 && (
                          <OverdueReschedulePopover
                            today={today}
                            tomorrow={tomorrow}
                            thisWeekend={thisWeekend}
                            nextMonday={nextMon}
                            locale={locale}
                            pending={isListTransitioning || reschedule.isPending || !hasPersistedTodo(g.items)}
                            onRescheduleTo={(dueOn) => startBulkReschedule(g.items, dueOn)}
                            onPickDate={() => openBulkReschedulePrompt(g.items)}
                          />
                        )}
                      </div>
                      {!isCollapsed && (
                        <div>
                          {groupCount === 0 ? (
                            <p className="px-3 py-2.5 text-xs text-subtle-foreground" data-testid={`todo-group-empty-${g.id}`}>
                              {t('display.emptyGroup')}
                            </p>
                          ) : (
                            renderListItems(g.items, g.tasks)
                          )}
                          {isTodayDueGroup && renderInlineDayQuickAdd(today)}
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )
          ) : layoutMode === 'table' ? (
            <div
              role="table"
              aria-label={t('title')}
              className={cn('w-full border-y border-border/70 text-sm transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}
              data-testid="my-work-table"
            >
              {tableHeaderRowgroup}
              <div role="rowgroup" className="ludy-cv-group">
                {filtered.todos.flatMap((todo) => tableRowsForTodo(todo, filtered.todos))}
              </div>
            </div>
          ) : (
            <div className={cn('border-y border-border/70 transition-opacity motion-reduce:transition-none', isListTransitioning && 'opacity-70')}>
              {renderListItems(filtered.todos)}
            </div>
          )}
          {(!effectiveProjectFilter || !needsWork) && todos.length >= LIST_LIMIT && <p className="text-xs text-subtle-foreground">{t('truncated', { count: String(LIST_LIMIT) })}</p>}
          {needsWork && effectiveListFilter === 'all' && work.data?.tasksTruncated && (
            <p className="text-xs text-subtle-foreground">
              {t('tasksTruncated')}{' '}
              <Link
                to="/$slug/tasks"
                params={{ slug }}
                search={{ filter: 'mine' }}
                className={cn('inline-flex min-w-0 max-w-full items-center min-h-6 text-link underline', PHONE_TARGET)}
              >
                <span className="truncate">{t('openTasks')}</span>
              </Link>
            </p>
          )}
          {act.error && <ErrorText>{errorMessage(act.error)}</ErrorText>}
          {reschedule.error && <ErrorText>{errorMessage(reschedule.error)}</ErrorText>}
          {quickUpdate.error && <ErrorText>{errorMessage(quickUpdate.error)}</ErrorText>}
          {!timeblockPrompt && (timeblockMutation.error || untimeblockMutation.error || focusBlockMutation.error) && (
            <ErrorText>{errorMessage(timeblockMutation.error ?? untimeblockMutation.error ?? focusBlockMutation.error)}</ErrorText>
          )}
          <p className="text-xs text-subtle-foreground">{t('shortcuts')}</p>
        </div>
        {showSplitCalendar && (
          <Suspense fallback={<ListSkeleton rows={3} />}>
            <LazyMyWorkSplitCalendarRail
            day={splitRailDay}
            today={today}
            dayHeading={dayBucketHeading(splitRailDay)}
            items={splitRailItems}
            unscheduledTodos={unscheduledTodos}
            workingHours={calendarQuery.data?.hours}
            timeZone={viewerTz}
            loading={calendarQuery.isPending}
            transitioning={isListTransitioning || timeblockMutation.isPending || focusBlockMutation.isPending}
            error={calendarQuery.error}
            writer={writer}
            vyOpen={vyOpen}
            syncStatus={{
              slug,
              connections: externalConnections,
              feed: personalTodoFeed,
              loading: syncStatusLoading,
              onOpenFeedDialog: () => setFeedDialogOpen(true),
            }}
            onDayChange={(nextDay) => {
              setSplitRailAnchor(nextDay);
            }}
            onOpenFullCalendar={() => {
              setCalendarAnchor(splitRailDay);
              setView('calendar');
            }}
            onOpenTodo={(todoId) => openTodoEditor(todoId)}
            onOpenTimeblock={(todo) => {
              if (isListTransitioning || isOptimisticTodoId(todo.id)) return;
              timeblockMutation.reset();
              untimeblockMutation.reset();
              const targetDay = todo.dueOn ?? splitRailDay;
              const duration = todo.durationMinutes ?? 30;
              setTimeblockPrompt({
                todo,
                dueOn: targetDay,
                dueTime: todo.dueTime ?? suggestFreeTimeForDay(targetDay, duration),
                durationMinutes: duration,
              });
            }}
            onQuickSchedule={(todo, targetDay) => {
              if (isListTransitioning || isOptimisticTodoId(todo.id)) return;
              timeblockMutation.reset();
              untimeblockMutation.reset();
              focusBlockMutation.reset();
              const duration = todo.durationMinutes ?? 30;
              setTimeblockPrompt({
                todo,
                dueOn: targetDay,
                dueTime: todo.dueTime ?? suggestFreeTimeForDay(targetDay, duration),
                durationMinutes: duration,
              });
            }}
            onSmartSchedule={({ todo, dueOn, dueTime, durationMinutes }) => {
              if (isListTransitioning || timeblockMutation.isPending || isOptimisticTodoId(todo.id)) return;
              timeblockMutation.mutate({
                todoId: todo.id,
                revision: todo.revision,
                dueOn,
                dueTime,
                durationMinutes,
              });
            }}
            onNoFreeSlot={() => toast(t('calendar.noFreeSlotToast'), 'error')}
            onScheduleTeamTask={(item) => {
              if (isListTransitioning) return;
              openTeamTaskFocusBlock(item);
            }}
            onOpenMeetingPrepNote={(item) => {
              if (isListTransitioning) return;
              meetingPrepMutation.mutate(item);
            }}
            creatingMeetingPrepId={creatingMeetingPrepId}
            onOpenVyPlanner={() => setVyOpen(true)}
          />
          </Suspense>
        )}
      </div>
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <LazyMyWorkShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        </Suspense>
      )}
      {focusSession && (
        <Suspense fallback={null}>
          <LazyMyWorkFocusBar
            session={focusSession}
            remainingSeconds={focusRemainingSeconds}
            overlayOpen={focusOverlayOpen}
            onOverlayOpenChange={setFocusOverlayOpen}
            onToggleRunning={handleFocusToggleRunning}
            onReset={handleFocusReset}
            onSkipPhase={handleFocusSkipPhase}
            onSelectFocusMinutes={handleFocusSelectMinutes}
            onSelectBreakMode={handleFocusSelectBreak}
            canCompleteTarget={canCompleteFocusTarget}
            completePending={act.isPending}
            onCompleteTarget={handleFocusCompleteTarget}
            canSyncProjectTime={writer && projectsActive}
            syncPending={focusSyncPending}
            onToggleSyncProjectTime={handleFocusToggleSyncProjectTime}
            onClose={handleFocusClose}
          />
        </Suspense>
      )}
      {editing !== null && (
        <Suspense fallback={null}>
          <LazyTodoDetailModal
            todoId={editing}
            lists={personalLists}
            writer={writer}
            onClose={() => {
              setPendingOpenOptimisticId(null);
              setEditing(null);
            }}
            onOpenTimeblock={(todo) => {
              timeblockMutation.reset();
              untimeblockMutation.reset();
              setTimeblockPrompt({
                todo,
                dueOn: todo.dueOn ?? today,
                dueTime: todo.dueTime ?? '09:00',
                durationMinutes: todo.durationMinutes ?? 30,
              });
            }}
            renderRecurrenceField={({ value, onChange }) => <TodoRecurrenceField value={value} onChange={onChange} />}
            renderSourceDetail={({ sourceNote, slug: s }) => <TodoSourceDetail sourceNote={sourceNote} slug={s} />}
          />
        </Suspense>
      )}
      {smartFilterDialog && (
        <Suspense fallback={null}>
          <LazyMyWorkSmartFilterDialog
          key={smartFilterDialog.mode === 'edit' ? `${smartFilterDialog.filter.id}:${smartFilterDialog.filter.revision}` : 'create'}
          open
          mode={smartFilterDialog.mode}
          initialName={smartFilterDialog.mode === 'edit' ? smartFilterDialog.filter.name : ''}
          initialColor={smartFilterDialog.mode === 'edit' ? smartFilterDialog.filter.color : DEFAULT_SMART_FILTER_COLOR}
          initialPinned={smartFilterDialog.mode === 'edit' ? smartFilterDialog.filter.pinned : true}
          initialCriteria={
            smartFilterDialog.mode === 'edit' ? smartFilterDialog.filter.criteria : smartFilterDialog.initialCriteria
          }
          pending={smartFilterCreate.isPending || smartFilterUpdate.isPending || smartFilterDelete.isPending}
          error={
            smartFilterCreate.error
              ? errorMessage(smartFilterCreate.error)
              : smartFilterUpdate.error
                ? errorMessage(smartFilterUpdate.error)
                : smartFilterDelete.error
                  ? errorMessage(smartFilterDelete.error)
                  : null
          }
          onOpenChange={(open) => {
            if (!open) setSmartFilterDialog(null);
          }}
          onSubmit={(value) => {
            if (smartFilterDialog.mode === 'create') {
              smartFilterCreate.mutate(value);
            } else {
              smartFilterUpdate.mutate({
                filterId: smartFilterDialog.filter.id,
                revision: smartFilterDialog.filter.revision,
                icon: smartFilterDialog.filter.icon,
                value,
              });
            }
          }}
          onDelete={
            smartFilterDialog.mode === 'edit'
              ? () => smartFilterDelete.mutate(smartFilterDialog.filter.id)
              : undefined
          }
        />
        </Suspense>
      )}
      {writer && listDialog && (
        <ListEditDialog
          mode={listDialog.mode}
          list={listDialog.list}
          open={listDialog !== null}
          onOpenChange={(open) => {
            if (!open) setListDialog(null);
          }}
          onCreated={(createdId) => {
            setListFilter(createdId);
            setView('open');
            setSelected(null);
          }}
          onDeleted={(deletedId) => {
            if (listFilter === deletedId) setListFilter('all');
            setSelected(null);
          }}
        />
      )}
      <RescheduleDialog
        state={reschedulePrompt}
        tomorrow={tomorrow}
        nextMonday={nextMon}
        pending={reschedule.isPending}
        error={reschedule.error}
        onDateChange={(dueOn) => setReschedulePrompt((cur) => (cur ? { ...cur, dueOn } : cur))}
        onClose={() => {
          setReschedulePrompt(null);
          reschedule.reset();
        }}
        onConfirm={(dueOn) => {
          if (!reschedulePrompt || list.isPlaceholderData) return;
          reschedule.mutate({ todoIds: reschedulePrompt.todoIds, dueOn, bulk: reschedulePrompt.bulk });
        }}
      />
      <TimeblockDialog
        state={timeblockPrompt}
        pending={isListTransitioning || timeblockMutation.isPending || untimeblockMutation.isPending || focusBlockMutation.isPending}
        error={timeblockMutation.error ?? untimeblockMutation.error ?? focusBlockMutation.error}
        onChange={(patch) =>
          setTimeblockPrompt((cur) => {
            if (!cur) return cur;
            return cur.todo ? { ...cur, ...patch } : { ...cur, ...patch };
          })
        }
        onClose={() => {
          setTimeblockPrompt(null);
          timeblockMutation.reset();
          untimeblockMutation.reset();
          focusBlockMutation.reset();
        }}
        onSave={(v) => !isListTransitioning && timeblockMutation.mutate(v)}
        onCreateFocusBlock={(v) => !isListTransitioning && focusBlockMutation.mutate(v)}
        onClear={(v) => !isListTransitioning && untimeblockMutation.mutate(v)}
      />
      {writer && feedDialogOpen && (
        <Suspense fallback={null}>
          <LazyTodoFeedDialog
            open={feedDialogOpen}
            onOpenChange={setFeedDialogOpen}
          />
        </Suspense>
      )}
      {writer && importOpen && (
        <Suspense fallback={null}>
          <LazyNoteImportDialog
          mode="todoist"
          open={importOpen}
          onOpenChange={setImportOpen}
          slug={slug}
          todoLists={personalLists}
          existingTodos={existingTodosForImport}
          defaultListId={activeList?.id ?? null}
          timeZone={viewerTz}
          onImported={(result) => {
            refresh();
            setView('open');
            if (result.listIds.length === 1 && result.listIds[0]) {
              setListFilter(result.listIds[0]);
            } else if (result.listIds.length > 1) {
              setListFilter('all');
            }
            if (result.todoIds[0]) setSelected(result.todoIds[0]);
          }}
        />
        </Suspense>
      )}
      {writer && (
        <TeamworkMobileQuickBar
          orgSlug={slug}
          lists={personalLists}
          listId={activeList ? activeList.id : null}
          timeZoneOverride={viewerTz}
          onCreated={() => {
            refresh();
          }}
        />
      )}
    </div>
  );
}
