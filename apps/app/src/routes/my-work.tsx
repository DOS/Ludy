// "Việc của tôi" (My work, issues #1673 and #1674, notes plan docs/plan/notes.md §3.10, steps N4 and N5): the member's
// own to-dos, which nobody else in the org reads (ADR-0037), and the open tasks of the positions they hold, marked
// "Việc nhóm". Open ones sit in the groups Quá hạn, Hôm nay, 7 ngày tới, Sau đó and Không hạn, by the due day, the
// to-dos in the member's own order; done ones and the trash have their own tabs. Quick add at the top saves on Enter;
// N, J, K, X and E work the to-dos from the keyboard (DESIGN.md §5.2). A to-do can be handed over to a position as a
// team task, after the member confirms the text the team will read.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  TODO_DURATION_PRESETS,
  TODO_LIST_COLORS,
  TODO_LIST_NAME_MAX,
  TODO_LIST_SECTION_NAME_MAX,
  TODO_LIST_SECTIONS_MAX,
  TODO_PRIORITIES,
  TODO_RECURRENCE_FREQS,
  TODO_RECURRENCE_INTERVAL_MAX,
  addTodoLocalDays,
  nextMondayFrom,
  nextTodoOccurrenceDate,
  normalizeTodoRecurrence,
  zonedDate,
  type MyWorkTask,
  type NoteLinkTargetInput,
  type Todo,
  type TodoCompleteResult,
  type TodoListColor,
  type TodoListSectionInput,
  type TodoListSort,
  type TodoListSummary,
  type TodoListView,
  type TodoPriority,
  type TodoRecurrence,
  type TodoRecurrenceFreq,
  type TodoSourceNote,
  type TodoStep,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { MyWorkDayStrip } from '../components/my-work-day-strip.tsx';
import { MyWorkVyPlannerPanel, MyWorkVyPlannerTrigger } from '../components/my-work-vy-planner.tsx';
import { NoteImportDialog } from '../components/note-import-dialog.tsx';
import { NoteLinks, RecordLinkAdder } from '../components/note-links.tsx';
import { TimeInput } from '../components/time-input.tsx';
import { TodoFeedDialog } from '../components/todo-feed-dialog.tsx';
import { TodoPriorityCheckbox } from '../components/todo-priority-checkbox.tsx';
import { Empty, ErrorText, ListSkeleton } from '../components/ui.tsx';
import { refreshProjectQueries } from '../components/project-task-dialog.tsx';
import { TaskChecklistBadge } from '../components/task-checklist.tsx';
import { TodoQuickAddBar } from '../components/todo-quick-add.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';
import {
  browserTimeZone,
  calendarDayRange,
  chunkTodoIds,
  filterMyWork,
  formatDayBucketShort,
  formatDayBucketWeekday,
  groupTodos,
  groupTodosBySection,
  groupUpcomingAgenda,
  handOverDescription,
  localDueDayOfTask,
  mergeMyWorkCalendarItems,
  moveTarget,
  myWorkProjects,
  myWorkShortcut,
  stepSelection,
  todoRecurrenceEqual,
  todoRecurrencePreset,
  type MyWorkAction,
  type MyWorkCalendarItem,
  type MyWorkCalendarMode,
  type TodoRecurrencePreset,
  type UpcomingHorizon,
} from '../lib/my-work.ts';
import {
  MY_WORK_NAV_SELECT_EVENT,
  buildMyWorkHref,
  clearPendingMyWorkNav,
  notifyMyWorkNavSelect,
  parseMyWorkSearch,
  peekPendingMyWorkNav,
  useMyWorkLayoutMode,
  useMyWorkSplitCalendar,
  type MyWorkNavSelection,
} from '../lib/my-work-prefs.ts';
import { parseTags, tagCounts } from '../lib/notes.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { taskTitleText } from '../lib/task-title.ts';

const LIST_COLOR_DOT: Record<TodoListColor, string> = {
  slate: 'bg-muted-foreground',
  blue: 'bg-label-blue',
  emerald: 'bg-label-green',
  amber: 'bg-label-yellow',
  rose: 'bg-label-red',
  violet: 'bg-label-purple',
};

const PRIORITY_BADGE_VARIANT: Record<TodoPriority, 'destructive' | 'warning' | 'brand' | 'outline'> = {
  1: 'destructive',
  2: 'warning',
  3: 'brand',
  4: 'outline',
};

function PriorityBadge({ priority }: { priority: TodoPriority }) {
  const t = useTranslations('myWork');
  if (priority === 4) return null;
  const label = t(`priorities.p${priority}`);
  return (
    <Badge variant={PRIORITY_BADGE_VARIANT[priority]} title={label} aria-label={label} data-testid="todo-priority-badge">
      <svg viewBox="0 0 12 12" className="size-3 shrink-0" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true">
        <path d="M2.5 1.5v9M2.5 2h6.5l-1.5 2.5L9 7H2.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {t('priorityShort', { level: String(priority) })}
    </Badge>
  );
}

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
};

// A result toast in the action's verb with an undo (DESIGN.md §4.5, #2003): the undo runs the inverse command, says it
// did, or why it could not, and reads the lists again. The inverse goes to the org the action ran in (clientForOrg),
// since the toast outlives a switch to another org.
function toastWithUndo(said: string, undone: string, inverse: () => Promise<unknown>, labels: { undo: string; failed: (reason: string) => string }) {
  const undo = async () => {
    try {
      await inverse();
      toast(undone);
    } catch (error) {
      toast(labels.failed(errorMessage(error)), 'error');
    } finally {
      refresh();
    }
  };
  toast(said, 'success', { action: { label: labels.undo, run: () => void undo() } });
}
type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;
// The most to-dos one list shows; a longer list says so.
const LIST_LIMIT = 500;

function DueChip({ todo }: { todo: TodoSummary }) {
  const t = useTranslations('myWork');
  const f = useFormat();
  if (todo.dueOn === null) return null;
  const label = todo.dueTime ? t('dueAt', { day: f.date(todo.dueOn), time: todo.dueTime }) : f.date(todo.dueOn);
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <Badge variant={todo.overdue ? 'destructive' : 'outline'} data-testid="todo-due">
        {todo.overdue && <span className="sr-only">{t('overdue')}: </span>}
        {label}
      </Badge>
      {todo.dueTime && todo.durationMinutes !== null && (
        <Badge variant="secondary" data-testid="todo-timeblock-badge">
          {t('timeblock.badge', { time: todo.dueTime, minutes: todo.durationMinutes })}
        </Badge>
      )}
    </span>
  );
}

function DeadlineChip({ deadlineDate, today }: { deadlineDate: string | null; today: string }) {
  const t = useTranslations('myWork');
  const f = useFormat();
  if (!deadlineDate) return null;
  const variant = deadlineDate < today ? 'destructive' : deadlineDate === today ? 'warning' : 'outline';
  return (
    <Badge variant={variant} className="gap-1" data-testid="todo-deadline">
      <ProjectIcon name="flag" className="size-3 shrink-0" />
      <span className="sr-only">{t('fieldDeadline')}: </span>
      {f.date(deadlineDate)}
    </Badge>
  );
}

/** Compact recurring schedule badge on a personal to-do row or editor (#3557). */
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
    <Badge variant="outline" className="gap-1" data-testid="todo-recurrence-badge">
      <RepeatIcon aria-hidden="true" className="size-3" />
      <span>{label}</span>
    </Badge>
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
        to="/o/$slug/notes"
        params={{ slug }}
        search={{ note: sourceNote.id }}
        data-testid="todo-source-note"
        aria-label={t('openSourceNote', { title: sourceNote.title ?? '' })}
        className="inline-flex max-w-44 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <Badge variant="outline" className="max-w-full hover:bg-muted">
          <span className="truncate">{t('sourceNoteBadge', { title: sourceNote.title ?? '' })}</span>
        </Badge>
      </Link>
    );
  }
  return (
    <Badge variant="outline" className="text-subtle-foreground" data-testid="todo-source-note-unavailable">
      {t('sourceNoteUnavailable')}
    </Badge>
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
        <Link to="/o/$slug/notes" params={{ slug }} search={{ note: sourceNote.id }} data-testid="todo-detail-source-note" className="inline-block text-link hover:underline">
          {sourceNote.title ?? ''}
        </Link>
      ) : (
        <span className="text-subtle-foreground" data-testid="todo-detail-source-note-unavailable">
          {t('sourceNoteUnavailable')}
        </span>
      )}
    </section>
  );
}

// Hands a to-do over to a position as a team task (#1674). The dialog shows the title and description the team will
// read, proposed from the to-do and editable; nothing goes to the task but what the member confirms here. It hands over
// the to-do as saved, so it waits while the editor holds unsaved changes (`disabled`), and it says when the task is due.
function HandOverDialog({ todo, disabled, onDone }: { todo: Todo; disabled: boolean; onDone: () => void }) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const f = useFormat();
  const hasProjects = projectsInstalled();
  const chart = useQuery(orpc.chart.get.queryOptions());
  const positions = (chart.data?.positions ?? []).filter((p) => p.status !== 'archived');
  const [open, setOpen] = useState(false);
  const [positionId, setPositionId] = useState('');
  const [projectId, setProjectId] = useState('');
  const projects = useQuery({
    ...orpc.projects.list.queryOptions({ input: {} }),
    enabled: open && hasProjects,
    retry: (count, error) => !isModuleOff(error) && count < 1,
  });
  const projectsActive = hasProjects && !isModuleOff(projects.error);
  const activeProjects = (projects.data?.projects ?? []).filter((p) => p.status !== 'archived');
  const [title, setTitle] = useState(todo.title);
  const [description, setDescription] = useState(() => handOverDescription(todo));
  const handOver = useMutation({
    mutationFn: (v: { positionId: string; projectId: string; title: string; description: string }) =>
      client.notes.todos.handOver({
        todoId: todo.id,
        revision: todo.revision,
        positionId: v.positionId,
        ...(v.projectId ? { projectId: v.projectId } : {}),
        title: v.title.trim(),
        description: v.description,
      }),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      if (hasProjects) void refreshProjectQueries();
      setOpen(false);
      onDone();
    },
  });
  const resetForm = () => {
    setPositionId('');
    setProjectId('');
    setTitle(todo.title);
    setDescription(handOverDescription(todo));
    handOver.reset();
  };
  const onOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) resetForm();
    else handOver.reset();
  };
  // The dialog renders in a portal but sits inside the editor's form in React's tree, so its submit stops here and
  // never saves the editor (the editor ignores keys from outside its own form).
  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (positionId && title.trim() && !handOver.isPending) handOver.mutate({ positionId, projectId, title, description });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Button type="button" variant="outline" disabled={disabled} title={disabled ? t('handOverSaveFirst') : undefined} onClick={() => onOpenChange(true)} data-testid="todo-hand-over">
        {t('handOver')}
      </Button>
      <DialogContent closeLabel={common('close')} className="sm:max-w-lg">
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t('handOverTitle')}</DialogTitle>
            <DialogDescription>{t('handOverHint')}</DialogDescription>
          </DialogHeader>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('handOverPosition')}</span>
            <NativeSelect required className="mt-1 w-full" value={positionId} onChange={(e) => setPositionId(e.target.value)} data-testid="hand-over-position">
              <NativeSelectOption value="">{t('handOverPick')}</NativeSelectOption>
              {positions.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.holder?.type === 'agent' ? t('handOverAgentHeld', { position: p.title }) : p.title}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          {projectsActive && (
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('handOverProject')}</span>
              <NativeSelect className="mt-1 w-full" value={projectId} onChange={(e) => setProjectId(e.target.value)} data-testid="hand-over-project">
                <NativeSelectOption value="">{t('handOverNoProject')}</NativeSelectOption>
                {activeProjects.map((p) => (
                  <NativeSelectOption key={p.id} value={p.id}>
                    {p.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('handOverTaskTitle')}</span>
            <Input required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1" />
          </label>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('handOverDescription')}</span>
            <Textarea rows={6} maxLength={10000} value={description} onChange={(e) => setDescription(e.target.value)} className="mt-1" />
          </label>
          <p className="text-xs text-subtle-foreground" data-testid="hand-over-due">
            {todo.dueOn === null ? t('handOverNoDue') : t('handOverDue', { due: todo.dueTime ? t('dueAt', { day: f.date(todo.dueOn), time: todo.dueTime }) : f.date(todo.dueOn) })}
          </p>
          {chart.data && positions.length === 0 && <p className="text-xs text-subtle-foreground">{t('handOverNoPositions')}</p>}
          {projectsActive && projects.error && <ErrorText>{errorMessage(projects.error)}</ErrorText>}
          {handOver.error && <ErrorText>{errorMessage(handOver.error)}</ErrorText>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>{common('cancel')}</DialogClose>
            <Button loading={handOver.isPending} type="submit" disabled={!positionId || !title.trim() || handOver.isPending}>
              {t('handOverConfirm')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function positionTitle(chart: Chart | undefined, id: string | null, root: string, unknown: string): string {
  if (id === null) return root;
  return chart?.positions.find((p) => p.id === id)?.title ?? unknown;
}

// A team task of a position the member holds (#1674): read here, worked on the task's own page.
function TaskRow({ task, slug, chart, projectsActive }: { task: MyWorkTask; slug: string; chart: Chart | undefined; projectsActive: boolean }) {
  const t = useTranslations('myWork');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  return (
    <li data-testid="my-work-task" className="flex flex-wrap items-center gap-3 px-4 py-2">
      <Badge variant="secondary">{t('teamTask')}</Badge>
      <Link to="/o/$slug/tasks/$id" params={{ slug, id: task.id }} className="min-w-0 flex-1 truncate text-sm text-link hover:underline">
        {taskTitleText(task)}
      </Link>
      {projectsActive && task.project && (
        <Link
          to="/o/$slug/projects/$id"
          params={{ slug, id: task.project.id }}
          data-testid="my-work-task-project"
          className="inline-flex max-w-44 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        >
          <Badge variant="outline" className="max-w-full hover:bg-muted">
            <span className="truncate">{task.project.name}</span>
          </Badge>
        </Link>
      )}
      {task.tainted && (
        <Badge variant="warning" title={tt('taintedHint')}>
          {tt('tainted')}
        </Badge>
      )}
      <span className="text-xs text-subtle-foreground">{positionTitle(chart, task.positionId, rootAssignee, tt('unknownPosition'))}</span>
      {task.steps && task.steps.total > 0 && (
        <TaskChecklistBadge
          steps={task.steps}
          label={t('stepsDone', { done: String(task.steps.done), total: String(task.steps.total) })}
        />
      )}
      {task.due && (
        <Badge variant={task.overdue ? 'destructive' : 'outline'}>
          {task.overdue && <span className="sr-only">{t('overdue')}: </span>}
          {f.dateTime(task.due)}
        </Badge>
      )}
    </li>
  );
}

const MY_WORK_TABLE_GRID =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center sm:grid-cols-[minmax(0,1fr)_9.5rem_8.5rem] md:grid-cols-[minmax(0,1fr)_9rem_8rem_10.5rem]';

function TaskTableRow({ task, slug, chart, projectsActive }: { task: MyWorkTask; slug: string; chart: Chart | undefined; projectsActive: boolean }) {
  const t = useTranslations('myWork');
  const tt = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const f = useFormat();
  return (
    <div
      role="row"
      data-testid="my-work-task"
      className={cn(MY_WORK_TABLE_GRID, 'border-b border-border/60 last:border-b-0 hover:bg-muted/30')}
    >
      <div role="cell" className="min-w-0 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary">{t('teamTask')}</Badge>
          <Link to="/o/$slug/tasks/$id" params={{ slug, id: task.id }} className="min-w-0 flex-1 truncate text-sm text-link hover:underline">
            {taskTitleText(task)}
          </Link>
          {projectsActive && task.project && (
            <Link
              to="/o/$slug/projects/$id"
              params={{ slug, id: task.project.id }}
              data-testid="my-work-task-project"
              className="inline-flex max-w-44 rounded-full focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Badge variant="outline" className="max-w-full hover:bg-muted">
                <span className="truncate">{task.project.name}</span>
              </Badge>
            </Link>
          )}
          {task.tainted && (
            <Badge variant="warning" title={tt('taintedHint')}>
              {tt('tainted')}
            </Badge>
          )}
          <span className="text-xs text-subtle-foreground">{positionTitle(chart, task.positionId, rootAssignee, tt('unknownPosition'))}</span>
          {task.steps && task.steps.total > 0 && (
            <TaskChecklistBadge
              steps={task.steps}
              label={t('stepsDone', { done: String(task.steps.done), total: String(task.steps.total) })}
            />
          )}
        </div>
      </div>
      <div role="cell" className="px-3 py-2 whitespace-nowrap">
        {task.due ? (
          <Badge variant={task.overdue ? 'destructive' : 'outline'}>
            {task.overdue && <span className="sr-only">{t('overdue')}: </span>}
            {f.dateTime(task.due)}
          </Badge>
        ) : (
          <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
        )}
      </div>
      <div role="cell" className="hidden px-3 py-2 whitespace-nowrap sm:block">
        <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>
      </div>
      <div role="cell" className="hidden px-3 py-2 whitespace-nowrap md:block">
        <span className="text-xs text-subtle-foreground">{t('teamTask')}</span>
      </div>
    </div>
  );
}

// The editor of one to-do: title, details, checklist steps, the due day and time and whether to be reminded (#1675),
// saved against its revision. The reminder is on unless the member turned it off: a to-do with a due day and no
// reminder had it turned off (or its time had passed when it was written). Untouched, the box sends nothing and the
// server keeps the reminder, moving an automatic one with the due day; a time picked elsewhere stays.
function TodoEditor({ todo, lists, onClose }: { todo: Todo; lists: readonly TodoListSummary[]; onClose: () => void }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const f = useFormat();
  const [title, setTitle] = useState(todo.title);
  const [details, setDetails] = useState(todo.details);
  const [steps, setSteps] = useState<TodoStep[]>(todo.checklist);
  const [newStep, setNewStep] = useState('');
  const [priority, setPriority] = useState<TodoPriority>(todo.priority);
  const [tagsInput, setTagsInput] = useState(todo.tags.join(', '));
  const [listId, setListId] = useState<string>(todo.listId ?? '');
  const [sectionId, setSectionId] = useState<string>(todo.sectionId ?? '');
  const [dueOn, setDueOn] = useState(todo.dueOn ?? '');
  const [dueTime, setDueTime] = useState(todo.dueTime ?? '');
  const [deadlineDate, setDeadlineDate] = useState(todo.deadlineDate ?? '');
  const [recurrence, setRecurrence] = useState<TodoRecurrence | null>(todo.recurrence);
  const [remind, setRemind] = useState(todo.remindAt !== null || todo.dueOn === null);
  const [remindTouched, setRemindTouched] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => titleRef.current?.focus(), []);
  const selectedList = lists.find((l) => l.id === listId);
  const availableSections = selectedList?.sections ?? [];
  const parsedTags = parseTags(
    tagsInput
      .split(',')
      .map((tag) => tag.trim().replace(/^#+/, ''))
      .join(','),
  );
  // A change not saved yet: the hand-over waits for it, so it never hands over a to-do other than the one shown.
  const dirty =
    title !== todo.title ||
    details !== todo.details ||
    JSON.stringify(steps) !== JSON.stringify(todo.checklist) ||
    priority !== todo.priority ||
    JSON.stringify(parsedTags) !== JSON.stringify(todo.tags) ||
    (listId || null) !== todo.listId ||
    (sectionId || null) !== todo.sectionId ||
    dueOn !== (todo.dueOn ?? '') ||
    dueTime !== (todo.dueTime ?? '') ||
    deadlineDate !== (todo.deadlineDate ?? '') ||
    !todoRecurrenceEqual(recurrence, todo.recurrence) ||
    remind !== (todo.remindAt !== null || todo.dueOn === null) ||
    newStep.trim() !== '';
  // The values of one save are its variables, so an edit made while it runs does not change what it sends.
  const save = useMutation({
    mutationFn: (v: {
      title: string;
      details: string;
      steps: TodoStep[];
      priority: TodoPriority;
      tags: string[];
      listId: string | null;
      sectionId: string | null;
      dueOn: string;
      dueTime: string;
      deadlineDate: string;
      recurrence: TodoRecurrence | null;
      remind: boolean;
      remindTouched: boolean;
    }) =>
      client.notes.todos.update({
        todoId: todo.id,
        revision: todo.revision,
        title: v.title.trim(),
        details: v.details,
        checklist: v.steps,
        priority: v.priority,
        tags: v.tags,
        listId: v.listId,
        sectionId: v.listId === null ? null : v.sectionId,
        dueOn: v.dueOn || null,
        dueTime: v.dueOn && v.dueTime ? v.dueTime : null,
        deadlineDate: v.deadlineDate || null,
        // A due day is read in the zone the to-do was written in, unless it gets a new day here.
        timeZone: v.dueOn && v.dueOn !== todo.dueOn ? browserTimeZone() : todo.timeZone,
        ...(v.remindTouched ? { reminder: v.remind ? ('auto' as const) : ('off' as const) } : {}),
        ...(todoRecurrenceEqual(v.recurrence, todo.recurrence) ? {} : { recurrence: v.recurrence ? normalizeTodoRecurrence(v.recurrence) : null }),
      }),
    onSuccess: () => {
      refresh();
      onClose();
    },
  });
  const completeStop = useMutation({
    mutationFn: () => client.notes.todos.complete({ todoId: todo.id, stopSeries: true }),
    onSuccess: (done) => {
      refresh();
      onClose();
      toastWithUndo(
        t('completedToast', { title: todo.title }),
        t('undoneToast', { title: todo.title }),
        () =>
          clientForOrg(slug).notes.todos.reopen({
            todoId: todo.id,
            expectedRevision: done.revision,
            ...(done.stoppedRecurrence ? { restoreRecurrence: done.stoppedRecurrence } : {}),
            ...(done.stoppedSiblings && done.stoppedSiblings.length > 0 ? { restoreSiblings: done.stoppedSiblings } : {}),
          }),
        { undo: common('undo'), failed: (reason) => common('undoFailed', { reason }) },
      );
    },
  });
  const remove = useMutation({
    mutationFn: () => client.notes.todos.delete({ todoId: todo.id }),
    onSuccess: () => {
      refresh();
      onClose();
      toastWithUndo(t('deletedToast', { title: todo.title }), t('undoneToast', { title: todo.title }), () => clientForOrg(slug).notes.todos.restore({ todoId: todo.id }), {
        undo: common('undo'),
        failed: (reason) => common('undoFailed', { reason }),
      });
    },
  });
  const linkAdd = useMutation({
    mutationFn: (target: NoteLinkTargetInput) => client.notes.todos.linkAdd({ todoId: todo.id, ...target }),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.notes.panel.key() });
    },
  });
  const linkRemove = useMutation({
    mutationFn: (linkId: string) => client.notes.todos.linkRemove({ linkId }),
    onSuccess: () => {
      refresh();
      void queryClient.invalidateQueries({ queryKey: orpc.notes.panel.key() });
    },
  });
  const addStep = () => {
    const text = newStep.trim();
    if (!text || steps.length >= 50) return;
    setSteps([...steps, { text, done: false }]);
    setNewStep('');
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim()) {
      save.mutate({
        title,
        details,
        steps,
        priority,
        tags: parsedTags,
        listId: listId || null,
        sectionId: sectionId || null,
        dueOn,
        dueTime,
        deadlineDate,
        recurrence,
        remind,
        remindTouched,
      });
    }
  };
  return (
    <div className="mt-2 border-t pt-3" data-testid="todo-editor">
      {todo.tainted && (
        <div className="mb-2 flex items-center gap-2">
          <Badge variant="proposal" title={t('taintedTodoHint')} data-testid="todo-editor-tainted-badge">
            {t('proposalMark')}
          </Badge>
        </div>
      )}
      <form onSubmit={submit} className="space-y-3" onKeyDown={(e) => e.key === 'Escape' && e.currentTarget.contains(e.target as Node) && onClose()}>
        <label className="block text-xs">
          <span className="text-subtle-foreground">{t('fieldTitle')}</span>
          <Input ref={titleRef} required maxLength={300} value={title} onChange={(e) => setTitle(e.target.value)} className="mt-1" />
        </label>
        <label className="block text-xs">
          <span className="text-subtle-foreground">{t('fieldDetails')}</span>
          <Textarea rows={3} maxLength={10000} value={details} onChange={(e) => setDetails(e.target.value)} className="mt-1" />
        </label>
        <fieldset className="space-y-2">
          <legend className="text-xs text-subtle-foreground">{t('checklist')}</legend>
          <ul className="space-y-1">
            {steps.map((step, i) => (
              <li key={i} className="flex items-center gap-2" data-testid="todo-step">
                <Checkbox
                  checked={step.done}
                  aria-label={t('stepDone', { step: step.text })}
                  onCheckedChange={(checked) => setSteps(steps.map((s, j) => (j === i ? { ...s, done: checked === true } : s)))}
                />
                <Input
                  aria-label={t('stepText', { n: String(i + 1) })}
                  maxLength={300}
                  value={step.text}
                  onChange={(e) => setSteps(steps.map((s, j) => (j === i ? { ...s, text: e.target.value } : s)))}
                  className={cn('h-8', step.done && 'text-subtle-foreground line-through')}
                />
                <Button type="button" variant="ghost" size="sm" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>
                  {t('removeStep')}
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <Input
              aria-label={t('newStep')}
              placeholder={t('newStep')}
              maxLength={300}
              value={newStep}
              onChange={(e) => setNewStep(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addStep();
                }
              }}
              className="h-8"
            />
            <Button type="button" variant="outline" size="sm" onClick={addStep} disabled={!newStep.trim() || steps.length >= 50}>
              {t('addStep')}
            </Button>
          </div>
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldPriority')}</span>
            <NativeSelect
              data-testid="todo-editor-priority"
              aria-label={t('fieldPriority')}
              value={String(priority)}
              onChange={(e) => setPriority(Number(e.target.value) as TodoPriority)}
              className="mt-1 h-9 w-full text-xs sm:h-8"
            >
              {TODO_PRIORITIES.map((p) => (
                <NativeSelectOption key={p} value={String(p)}>
                  {t(`priorities.p${p}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldTags')}</span>
            <Input
              data-testid="todo-editor-tags"
              aria-label={t('fieldTags')}
              placeholder={t('tagsPlaceholder')}
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
              className="mt-1 h-9 text-xs sm:h-8"
            />
          </label>
        </div>
        {parsedTags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {parsedTags.map((tag) => (
              <Badge key={tag} variant="outline" className="text-xs font-normal">
                #{tag}
              </Badge>
            ))}
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldList')}</span>
            <NativeSelect
              data-testid="todo-editor-list"
              aria-label={t('fieldList')}
              value={listId}
              onChange={(e) => {
                const nextId = e.target.value;
                setListId(nextId);
                const nextList = lists.find((l) => l.id === nextId);
                if (!nextList || !nextList.sections.some((s) => s.id === sectionId)) {
                  setSectionId('');
                }
              }}
              className="mt-1 h-9 w-full text-xs sm:h-8"
            >
              <NativeSelectOption value="">{t('listInbox')}</NativeSelectOption>
              {lists.map((l) => (
                <NativeSelectOption key={l.id} value={l.id}>
                  {l.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>
          {listId && availableSections.length > 0 && (
            <label className="block text-xs">
              <span className="text-subtle-foreground">{t('fieldSection')}</span>
              <NativeSelect
                data-testid="todo-editor-section"
                aria-label={t('fieldSection')}
                value={sectionId}
                onChange={(e) => setSectionId(e.target.value)}
                className="mt-1 h-9 w-full text-xs sm:h-8"
              >
                <NativeSelectOption value="">{t('noSection')}</NativeSelectOption>
                {availableSections.map((s) => (
                  <NativeSelectOption key={s.id} value={s.id}>
                    {s.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldDueOn')}</span>
            <DateInput value={dueOn} onChange={setDueOn} className="mt-1" aria-label={t('fieldDueOn')} />
          </label>
          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldDueTime')}</span>
            <TimeInput value={dueTime} onChange={setDueTime} disabled={!dueOn} className="mt-1" aria-label={t('fieldDueTime')} />
          </label>
          <label className="block text-xs" data-testid="todo-editor-deadline">
            <span className="text-subtle-foreground">{t('fieldDeadline')}</span>
            <DateInput value={deadlineDate} onChange={setDeadlineDate} className="mt-1" aria-label={t('fieldDeadline')} />
          </label>
        </div>
        <TodoRecurrenceField value={recurrence} onChange={setRecurrence} />
        <label className="flex items-start gap-2 text-xs">
          <Checkbox
            checked={remind && (dueOn !== '' || todo.remindAt !== null)}
            disabled={!dueOn && todo.remindAt === null}
            onCheckedChange={(checked) => {
              setRemind(checked === true);
              setRemindTouched(true);
            }}
            className="mt-0.5"
            data-testid="todo-remind"
          />
          <span>
            <span className="block text-foreground">{t('fieldRemind')}</span>
            <span className="block text-subtle-foreground">
              {todo.remindAt && Date.parse(todo.remindAt) > Date.now() && remind && !remindTouched && dueOn === (todo.dueOn ?? '') && dueTime === (todo.dueTime ?? '')
                ? t('remindAt', { time: f.dateTime(todo.remindAt) })
                : t('remindHint')}
            </span>
          </span>
        </label>
        <TodoSourceDetail sourceNote={todo.sourceNote} slug={slug} />
        <NoteLinks
          links={todo.links}
          slug={slug}
          onRemove={todo.deletedAt === null ? (linkId) => linkRemove.mutate(linkId) : undefined}
          removingId={linkRemove.isPending ? linkRemove.variables : undefined}
        />
        {linkRemove.error && <ErrorText>{errorMessage(linkRemove.error)}</ErrorText>}
        {todo.deletedAt === null && (
          <RecordLinkAdder
            existingLinks={todo.links}
            onAdd={(target) => linkAdd.mutateAsync(target)}
            adding={linkAdd.isPending}
            error={linkAdd.error}
            onClearError={() => linkAdd.reset()}
          />
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button loading={save.isPending} type="submit" disabled={save.isPending || !title.trim()}>
            {t('save')}
          </Button>
          <Button type="button" variant="outline" onClick={onClose}>
            {t('cancel')}
          </Button>
          {todo.status === 'open' && todo.deletedAt === null && todo.recurrence !== null && (
            <Button
              type="button"
              variant="outline"
              loading={completeStop.isPending}
              disabled={completeStop.isPending || dirty}
              onClick={() => completeStop.mutate()}
              data-testid="todo-complete-stop-series"
            >
              {t('recurrence.stopSeries')}
            </Button>
          )}
          {todo.status === 'open' && todo.deletedAt === null && <HandOverDialog todo={todo} disabled={dirty} onDone={onClose} />}
          <Button type="button" variant="destructive" className="ml-auto" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {t('delete')}
          </Button>
        </div>
        {dirty && todo.status === 'open' && <p className="text-xs text-subtle-foreground">{t('handOverSaveFirst')}</p>}
        {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
        {completeStop.error && <ErrorText>{errorMessage(completeStop.error)}</ErrorText>}
        {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
      </form>
    </div>
  );
}

function EditorFor({ id, lists, onClose }: { id: string; lists: readonly TodoListSummary[]; onClose: () => void }) {
  const todo = useQuery(orpc.notes.todos.get.queryOptions({ input: { todoId: id } }));
  if (todo.isPending) return <ListSkeleton rows={1} />;
  if (todo.error) return <ErrorText>{errorMessage(todo.error)}</ErrorText>;
  // Keyed by revision, so a change saved elsewhere opens fresh.
  return <TodoEditor key={`${todo.data.id}:${todo.data.revision}`} todo={todo.data} lists={lists} onClose={onClose} />;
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
                  if (e.key === 'Enter') {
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

interface TimeblockPromptState {
  todo: TodoSummary;
  dueOn: string;
  dueTime: string;
  durationMinutes: number;
}

function TimeblockDialog({
  state,
  pending,
  error,
  onChange,
  onClose,
  onSave,
  onClear,
}: {
  state: TimeblockPromptState | null;
  pending: boolean;
  error: unknown;
  onChange: (patch: Partial<Pick<TimeblockPromptState, 'dueOn' | 'dueTime' | 'durationMinutes'>>) => void;
  onClose: () => void;
  onSave: (v: { todoId: string; revision: number; dueOn: string; dueTime: string; durationMinutes: number }) => void;
  onClear: (v: { todoId: string; revision: number; title: string }) => void;
}) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  if (!state) return null;
  const canSave = state.dueOn !== '' && /^([01]\d|2[0-3]):[0-5]\d$/.test(state.dueTime) && !pending;
  const isTimeblocked = state.todo.dueTime !== null && state.todo.durationMinutes !== null;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent closeLabel={common('close')} className="max-w-md" data-testid="timeblock-dialog">
        <DialogHeader>
          <DialogTitle>{t('timeblock.title')}</DialogTitle>
          <DialogDescription className="truncate">{state.todo.title}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSave) return;
            onSave({
              todoId: state.todo.id,
              revision: state.todo.revision,
              dueOn: state.dueOn,
              dueTime: state.dueTime,
              durationMinutes: state.durationMinutes,
            });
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
            {isTimeblocked && (
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                className="mr-auto max-md:min-h-11"
                data-testid="timeblock-clear-btn"
                onClick={() => onClear({ todoId: state.todo.id, revision: state.todo.revision, title: state.todo.title })}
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

type MyWorkTab = TodoListView | 'upcoming' | 'calendar';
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
  const nextMon = nextMondayFrom(today);
  const freshToday = () => zonedDate(viewerTz, Date.now());
  const freshTomorrow = () => addTodoLocalDays(zonedDate(viewerTz, Date.now()), 1);
  const freshNextMonday = () => nextMondayFrom(zonedDate(viewerTz, Date.now()));
  const [layoutMode, setLayoutMode] = useMyWorkLayoutMode();
  const [splitCalendarOpen, setSplitCalendarOpen] = useMyWorkSplitCalendar();
  const initialNav = useMemo<MyWorkNavSelection | null>(() => peekPendingMyWorkNav() ?? parseMyWorkSearch(undefined), []);
  const [view, setView] = useState<MyWorkTab>(() => (initialNav?.bucket === 'upcoming' ? 'upcoming' : 'open'));
  const [horizon, setHorizon] = useState<UpcomingHorizon>(7);
  const [listFilter, setListFilter] = useState<'all' | 'inbox' | string>(() => {
    if (initialNav?.bucket === 'inbox') return 'inbox';
    if (initialNav?.bucket === 'list' && initialNav.listId) return initialNav.listId;
    return 'all';
  });
  const [selectedDayFilter, setSelectedDayFilter] = useState<string | null>(() => (initialNav?.bucket === 'today' ? today : null));
  const [weekAnchor, setWeekAnchor] = useState<string>(() => today);
  const [inlineAddDay, setInlineAddDay] = useState<string | null>(null);
  const [inlineDeadlineId, setInlineDeadlineId] = useState<string | null>(null);
  const [inlineDueId, setInlineDueId] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState<TodoPriority | null>(null);
  const [sortMode, setSortMode] = useState<TodoListSort>('manual');
  const [projectFilter, setProjectFilter] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [listDialog, setListDialog] = useState<{ mode: 'create'; list: null } | { mode: 'edit'; list: TodoListSummary } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [feedDialogOpen, setFeedDialogOpen] = useState(false);
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const writer = role !== undefined && role !== 'viewer';
  const [draggedTodoId, setDraggedTodoId] = useState<string | null>(null);
  const draggedTodoIdRef = useRef<string | null>(null);
  const [dropDay, setDropDay] = useState<string | null>(null);
  const [reschedulePrompt, setReschedulePrompt] = useState<ReschedulePromptState | null>(null);
  const [timeblockPrompt, setTimeblockPrompt] = useState<TimeblockPromptState | null>(null);
  const [calendarMode, setCalendarMode] = useState<MyWorkCalendarMode>('day');
  const [calendarAnchor, setCalendarAnchor] = useState<string>(() => today);
  const [vyOpen, setVyOpen] = useState(false);
  const vyTriggerRef = useRef<HTMLButtonElement>(null);
  const quickAdd = useRef<HTMLInputElement>(null);
  const live = useStreamLive();
  // Read again every minute while the stream is down, and every few minutes anyway: the groups move with the clock
  // (midnight, a due time passing), which sends no hint. The open view also brings the tasks of my positions.
  const refetchInterval = pollEvery(live, 60_000, SAFETY_POLL_MS);
  const listsQuery = useQuery({ ...orpc.notes.todos.lists.list.queryOptions({ input: {} }), refetchInterval });
  const personalLists = listsQuery.data?.lists ?? [];
  const activeList = listFilter !== 'all' && listFilter !== 'inbox' ? personalLists.find((l) => l.id === listFilter) : undefined;
  const effectiveListFilter = listFilter === 'all' || listFilter === 'inbox' || activeList ? listFilter : 'all';
  const listById = useMemo(() => new Map(personalLists.map((l) => [l.id, l])), [personalLists]);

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
  const work = useQuery({ ...orpc.notes.todos.myWork.queryOptions({ input: myWorkInput }), refetchInterval, enabled: needsWork });
  const closed = useQuery({ ...orpc.notes.todos.list.queryOptions({ input: closedInput }), refetchInterval, enabled: view === 'done' || view === 'trash' });
  const hasTodoFilters = effectiveListFilter !== 'all' || tagFilter !== '' || priorityFilter !== null;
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
  const filtered = useMemo(
    () => (needsWork ? filterMyWork(todos, tasks, effectiveProjectFilter) : { todos, tasks }),
    [needsWork, todos, tasks, effectiveProjectFilter],
  );
  const groups = useMemo(() => (view === 'open' && !activeList ? groupTodos(filtered.todos, filtered.tasks) : []), [view, activeList, filtered.todos, filtered.tasks]);
  const sectionGroups = useMemo(
    () => (view === 'open' && activeList ? groupTodosBySection(filtered.todos, activeList.sections) : []),
    [view, activeList, filtered.todos],
  );
  const upcoming = useMemo(
    () => (view === 'upcoming' ? groupUpcomingAgenda(filtered.todos, filtered.tasks, today, horizon, viewerTz) : null),
    [view, filtered.todos, filtered.tasks, today, horizon, viewerTz],
  );
  const calendarRange = useMemo(
    () => calendarDayRange(view === 'calendar' ? calendarAnchor : (selectedDayFilter ?? today), view === 'calendar' ? calendarMode : 'day', viewerTz),
    [view, calendarAnchor, selectedDayFilter, today, calendarMode, viewerTz],
  );
  const needsCalendarData = view === 'calendar' || (splitCalendarOpen && needsWork);
  const calendarQuery = useQuery({
    ...orpc.calendar.get.queryOptions({ input: { from: calendarRange.from, to: calendarRange.to } }),
    enabled: needsCalendarData,
    refetchInterval,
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
            events: calendarQuery.data?.events ?? [],
            agendaEvents,
          })
        : ({} as Record<string, MyWorkCalendarItem[]>),
    [needsCalendarData, calendarRange.days, viewerTz, filtered.todos, calendarQuery.data?.events, agendaEvents],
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
            (selectedDayFilter === today && (g.id === 'today' || g.id === 'overdue')),
        ),
        tasks: g.tasks.filter(
          (task) =>
            localDueDayOfTask(task, viewerTz) === selectedDayFilter ||
            (selectedDayFilter === today && (g.id === 'today' || g.id === 'overdue')),
        ),
      }))
      .filter((g) => g.items.length > 0 || g.tasks.length > 0);
  }, [view, activeList, selectedDayFilter, groups, today, viewerTz]);
  const unscheduledTodos = useMemo(
    () =>
      view === 'calendar'
        ? filtered.todos.filter(
            (item) =>
              item.status === 'open'
              && item.deletedAt === null
              && (item.dueTime === null || item.durationMinutes === null || item.calendarEventId === null),
          )
        : [],
    [view, filtered.todos],
  );
  const overduePersonalTodos = useMemo(() => (needsWork ? filtered.todos.filter((item) => item.overdue) : []), [needsWork, filtered.todos]);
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
  // The order J and K walk: as the screen shows the rows.
  const order = useMemo(() => {
    if (view === 'open') {
      return activeList ? visibleSectionGroups.flatMap((s) => s.items.map((i) => i.id)) : visibleGroups.flatMap((g) => g.items.map((i) => i.id));
    }
    if (view === 'upcoming' && upcoming) return [...upcoming.overdueTodos, ...upcoming.days.flatMap((d) => d.todos)].map((i) => i.id);
    if (view === 'calendar') {
      const scheduledIds = calendarRange.days.flatMap((d) =>
        (calendarItemsByDay[d] ?? []).map((item) => item.todo?.id).filter((id): id is string => Boolean(id)),
      );
      return [...new Set([...scheduledIds, ...unscheduledTodos.map((i) => i.id)])];
    }
    return todos.map((i) => i.id);
  }, [view, activeList, visibleSectionGroups, visibleGroups, upcoming, calendarRange.days, calendarItemsByDay, unscheduledTodos, todos]);
  const visibleSelected = selected && order.includes(selected) ? selected : null;

  const act = useMutation({
    // A completion carries the to-do's title and schedule as shown when asked for: by the answer, the list may move on.
    mutationFn: (
      v:
        | { what: 'complete'; todoId: string; title: string; dueOn: string | null; timeZone: string; recurrence: TodoRecurrence | null }
        | { what: 'reopen' | 'restore'; todoId: string }
        | { what: 'reorder'; todoId: string; place: 'before' | 'after'; anchorId: string },
    ) => {
      switch (v.what) {
        case 'reorder':
          return client.notes.todos.reorder({ todoId: v.todoId, place: v.place, anchorId: v.anchorId });
        case 'complete':
          return client.notes.todos.complete({ todoId: v.todoId });
        case 'reopen':
          return client.notes.todos.reopen({ todoId: v.todoId });
        case 'restore':
          return client.notes.todos.restore({ todoId: v.todoId });
      }
    },
    // Completing (the box or the X key) moves the to-do to Done and spawns the next occurrence when recurring.
    onSuccess: (result, v) => {
      if (v.what !== 'complete') return;
      const { title } = v;
      const completeRes = result as TodoCompleteResult;
      const nextTodoId = completeRes.nextTodoId ?? null;
      if (nextTodoId) {
        const nextDue = completeRes.nextDueOn ?? (v.recurrence ? nextTodoOccurrenceDate(v.recurrence, v.dueOn ?? zonedDate(v.timeZone, Date.now())) : null);
        toastWithUndo(
          nextDue ? t('recurrence.completedNextToast', { title, due: f.date(nextDue) }) : t('completedToast', { title }),
          t('undoneToast', { title }),
          () => clientForOrg(slug).notes.todos.reopen({ todoId: v.todoId, undoNextTodoId: nextTodoId }),
          { undo: common('undo'), failed: (reason) => common('undoFailed', { reason }) },
        );
        return;
      }
      toastWithUndo(t('completedToast', { title }), t('undoneToast', { title }), () => clientForOrg(slug).notes.todos.reopen({ todoId: v.todoId }), {
        undo: common('undo'),
        failed: (reason) => common('undoFailed', { reason }),
      });
    },
    onSettled: refresh,
  });

  const reschedule = useMutation({
    mutationFn: async (v: { todoIds: string[]; dueOn: string; bulk?: boolean }) => {
      const updatedIds: string[] = [];
      for (const batch of chunkTodoIds(v.todoIds)) {
        const res = await client.notes.todos.reschedule({ todoIds: batch, dueOn: v.dueOn });
        updatedIds.push(...res.todoIds);
      }
      return updatedIds;
    },
    onSuccess: (updatedIds, v) => {
      setReschedulePrompt(null);
      const due = f.date(v.dueOn);
      toast(v.bulk ? t('reschedule.bulkMovedToast', { count: updatedIds.length, due }) : t('reschedule.movedToast', { due }), 'success');
    },
    onSettled: refresh,
  });

  const timeblockMutation = useMutation({
    mutationFn: (v: { todoId: string; revision: number; dueOn: string; dueTime: string; durationMinutes: number }) =>
      client.notes.todos.timeblock({
        todoId: v.todoId,
        revision: v.revision,
        dueOn: v.dueOn,
        dueTime: v.dueTime,
        durationMinutes: v.durationMinutes,
        timeZone: viewerTz,
      }),
    onSuccess: (_res, v) => {
      setTimeblockPrompt(null);
      toast(t('timeblock.savedToast', { time: v.dueTime, minutes: v.durationMinutes }), 'success');
    },
    onSettled: refresh,
  });

  const untimeblockMutation = useMutation({
    mutationFn: (v: { todoId: string; revision: number; title: string }) =>
      client.notes.todos.untimeblock({ todoId: v.todoId, revision: v.revision, clearDueTime: true }),
    onSuccess: (_res, v) => {
      setTimeblockPrompt(null);
      toast(t('timeblock.clearedToast', { title: v.title }), 'success');
    },
    onSettled: refresh,
  });

  const quickUpdate = useMutation({
    mutationFn: async (v: {
      todoId: string;
      dueOn?: string | null;
      deadlineDate?: string | null;
      listId?: string | null;
    }) => {
      const full = await client.notes.todos.get({ todoId: v.todoId });
      const nextDueOn = v.dueOn !== undefined ? v.dueOn : full.dueOn;
      const nextDueTime = nextDueOn ? full.dueTime : null;
      const nextListId = v.listId !== undefined ? v.listId : full.listId;
      return client.notes.todos.update({
        todoId: full.id,
        revision: full.revision,
        title: full.title,
        details: full.details,
        checklist: full.checklist,
        priority: full.priority,
        tags: full.tags,
        listId: nextListId,
        sectionId: nextListId !== full.listId ? null : full.sectionId,
        dueOn: nextDueOn,
        dueTime: nextDueTime,
        deadlineDate: v.deadlineDate !== undefined ? v.deadlineDate : full.deadlineDate,
        timeZone: v.dueOn !== undefined && nextDueOn !== full.dueOn ? viewerTz : full.timeZone,
      });
    },
    onSuccess: () => {
      setInlineDeadlineId(null);
      setInlineDueId(null);
    },
    onSettled: refresh,
  });

  useEffect(() => {
    const applySelection = (sel: MyWorkNavSelection | null) => {
      if (!sel) return;
      setSelected(null);
      setEditing(null);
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
      applySelection(parseMyWorkSearch(typeof window.location?.search === 'string' ? window.location.search : '') ?? { bucket: 'all' });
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

  const shortcuts = useRef<Partial<Record<MyWorkAction, () => void>>>({});
  // The handlers of this render, set after it commits; the key listener reads them through the ref.
  useEffect(() => {
    shortcuts.current = {
      new: () => quickAdd.current?.focus(),
      next: () => setSelected(stepSelection(order, visibleSelected, 1)),
      previous: () => setSelected(stepSelection(order, visibleSelected, -1)),
      ...(visibleSelected && needsWork
        ? {
            done: () => {
              const target = filtered.todos.find((x) => x.id === visibleSelected);
              act.mutate({
                what: 'complete',
                todoId: visibleSelected,
                title: target?.title ?? '',
                dueOn: target?.dueOn ?? null,
                timeZone: target?.timeZone ?? viewerTz,
                recurrence: target?.recurrence ?? null,
              });
            },
          }
        : {}),
      ...(visibleSelected && needsWork ? { edit: () => setEditing(visibleSelected) } : {}),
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
    const onKey = (event: KeyboardEvent) => {
      const action = myWorkShortcut(event);
      const handler = action ? shortcuts.current[action] : undefined;
      if (!handler) return;
      event.preventDefault();
      handler();
    };
    window.addEventListener('keydown', onKey);
    return () => {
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

  const row = (todo: TodoSummary, group: readonly TodoSummary[]) => {
    const up = view === 'open' && sortMode === 'manual' ? moveTarget(group, todo.id, 'up') : null;
    const down = view === 'open' && sortMode === 'manual' ? moveTarget(group, todo.id, 'down') : null;
    const todoList = todo.listId ? listById.get(todo.listId) : undefined;
    const canDrag = view === 'upcoming' && todo.status === 'open' && editing !== todo.id && !reschedule.isPending;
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
        onDragEnd={
          canDrag
            ? () => {
                draggedTodoIdRef.current = null;
                setDraggedTodoId(null);
                setDropDay(null);
              }
            : undefined
        }
        className={cn(
          'flex flex-wrap items-center gap-2 px-4 py-2 sm:gap-3',
          visibleSelected === todo.id && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
          draggedTodoId === todo.id && 'opacity-60',
        )}
      >
        {(needsWork || view === 'done') && (todo.status === 'open' || todo.status === 'done') ? (
          <TodoPriorityCheckbox
            priority={todo.priority}
            checked={todo.status === 'done'}
            ariaLabel={todo.status === 'done' ? t('reopenTodo', { title: todo.title }) : t('completeTodo', { title: todo.title })}
            disabled={act.isPending}
            onCheckedChange={(checked) =>
              act.mutate(
                checked
                  ? { what: 'complete', todoId: todo.id, title: todo.title, dueOn: todo.dueOn, timeZone: todo.timeZone, recurrence: todo.recurrence }
                  : { what: 'reopen', todoId: todo.id },
              )
            }
          />
        ) : needsWork || view === 'done' ? (
          // A handed-over to-do has no checkbox; the space keeps its title in line with the others.
          <span aria-hidden="true" className="size-4 shrink-0" />
        ) : null}
        <button
          type="button"
          data-testid="todo-title"
          className={cn('min-h-6 min-w-40 flex-1 truncate text-left text-sm text-foreground hover:underline focus-visible:underline focus-visible:outline-none', todo.status === 'done' && 'text-subtle-foreground line-through')}
          onClick={() => {
            setSelected(todo.id);
            if (view !== 'trash') setEditing(todo.id);
          }}
        >
          {todo.title}
        </button>
        <PriorityBadge priority={todo.priority} />
        {todo.tags.map((tag) => (
          <Button
            key={tag}
            type="button"
            variant={tagFilter === tag ? 'secondary' : 'outline'}
            size="sm"
            data-testid="todo-tag-chip"
            aria-label={t('tagShow', { tag })}
            onClick={() => {
              setTagFilter((current) => (current === tag ? '' : tag));
              setSelected(null);
            }}
            className="h-auto rounded-full px-2 py-0.5 text-xs font-normal"
          >
            #{tag}
          </Button>
        ))}
        {effectiveListFilter === 'all' && todoList && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="todo-list-badge"
            onClick={() => {
              setListFilter(todoList.id);
              setSelected(null);
            }}
            className="h-auto gap-1.5 rounded-full px-2 py-0.5 text-xs text-subtle-foreground"
          >
            <span className={cn('size-2 rounded-full', LIST_COLOR_DOT[todoList.color ?? 'slate'])} aria-hidden="true" />
            <span className="max-w-28 truncate">{todoList.name}</span>
          </Button>
        )}
        {todo.steps.total > 0 && (
          <span className="text-xs text-subtle-foreground tabular-nums" aria-label={t('stepsDone', { done: String(todo.steps.done), total: String(todo.steps.total) })}>
            {todo.steps.done}/{todo.steps.total}
          </span>
        )}
        <TodoSourceBadge sourceNote={todo.sourceNote} slug={slug} />
        {todo.tainted && (
          <Badge variant="proposal" title={t('taintedTodoHint')} data-testid="todo-tainted-badge">
            {t('proposalMark')}
          </Badge>
        )}
        <TodoRecurrenceBadge recurrence={todo.recurrence} />
        <DueChip todo={todo} />
        <DeadlineChip deadlineDate={todo.deadlineDate} today={today} />
        {needsWork && todo.status === 'open' && writer && (
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => {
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
                size="sm"
                className="max-md:min-h-11"
                disabled={untimeblockMutation.isPending}
                onClick={() => untimeblockMutation.mutate({ todoId: todo.id, revision: todo.revision, title: todo.title })}
                data-testid="todo-untimeblock-btn"
              >
                {t('timeblock.clear')}
              </Button>
            )}
          </div>
        )}
        {needsWork && todo.status === 'open' && todo.overdue && (
          <div className="flex flex-wrap items-center gap-1" data-testid="todo-overdue-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={reschedule.isPending}
              onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: freshTomorrow() })}
              data-testid="todo-reschedule-tomorrow"
            >
              {t('reschedule.tomorrow')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={reschedule.isPending}
              onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: freshNextMonday() })}
              data-testid="todo-reschedule-next-monday"
            >
              {t('reschedule.nextMonday')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={reschedule.isPending}
              onClick={() => setReschedulePrompt({ todoIds: [todo.id], bulk: false, dueOn: freshTomorrow() })}
              data-testid="todo-reschedule-pick"
            >
              {t('reschedule.pickDate')}
            </Button>
          </div>
        )}
        {view === 'upcoming' && todo.status === 'open' && (
          <div className="flex flex-wrap items-center gap-1" data-testid="todo-upcoming-move">
            {todo.dueOn && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={reschedule.isPending}
                  aria-label={t('upcoming.prevDay', { title: todo.title })}
                  onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, -1) })}
                  data-testid="todo-move-prev-day"
                >
                  ‹
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={reschedule.isPending}
                  aria-label={t('upcoming.nextDay', { title: todo.title })}
                  onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, 1) })}
                  data-testid="todo-move-next-day"
                >
                  ›
                </Button>
              </>
            )}
            <NativeSelect
              aria-label={t('upcoming.moveDateLabel', { title: todo.title })}
              value=""
              disabled={reschedule.isPending}
              onChange={(e) => {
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
          <Link to="/o/$slug/tasks/$id" params={{ slug, id: todo.taskId }} data-testid="todo-handed-over" className="text-xs text-link hover:underline">
            <Badge variant="secondary">{t('handedOver')}</Badge> {t('openTask')}
          </Link>
        )}
        {view === 'done' && todo.doneAt && <span className="text-xs text-subtle-foreground">{t('doneOn', { at: f.dateTime(todo.doneAt) })}</span>}
        {view === 'open' && (
          <span className="flex gap-1">
            <Button type="button" variant="ghost" size="sm" disabled={!up || act.isPending} aria-label={t('moveUp', { title: todo.title })} onClick={() => up && act.mutate({ what: 'reorder', todoId: todo.id, ...up })}>
              ↑
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={!down || act.isPending} aria-label={t('moveDown', { title: todo.title })} onClick={() => down && act.mutate({ what: 'reorder', todoId: todo.id, ...down })}>
              ↓
            </Button>
          </span>
        )}
        {view === 'trash' && (
          <Button type="button" variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate({ what: 'restore', todoId: todo.id })}>
            {t('restore')}
          </Button>
        )}
        {editing === todo.id && (
          <div className="basis-full">
            {/* A save or delete that ends after another to-do was opened leaves that one's editor open. */}
            <EditorFor id={todo.id} lists={personalLists} onClose={() => setEditing((current) => (current === todo.id ? null : current))} />
          </div>
        )}
      </li>
    );
  };

  const tableRowsForTodo = (todo: TodoSummary, group: readonly TodoSummary[]) => {
    const up = view === 'open' && sortMode === 'manual' ? moveTarget(group, todo.id, 'up') : null;
    const down = view === 'open' && sortMode === 'manual' ? moveTarget(group, todo.id, 'down') : null;
    const todoList = todo.listId ? listById.get(todo.listId) : undefined;
    const canDrag = view === 'upcoming' && todo.status === 'open' && editing !== todo.id && !reschedule.isPending;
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
        onDragEnd={
          canDrag
            ? () => {
                draggedTodoIdRef.current = null;
                setDraggedTodoId(null);
                setDropDay(null);
              }
            : undefined
        }
        className={cn(
          MY_WORK_TABLE_GRID,
          'border-b border-border/60 last:border-b-0 hover:bg-muted/25',
          visibleSelected === todo.id && 'bg-primary/5 ring-1 ring-primary/40 ring-inset',
          draggedTodoId === todo.id && 'opacity-60',
        )}
      >
        <div role="cell" className="min-w-0 px-3 py-1.5">
          <div className={cn('flex min-w-0 flex-wrap items-center gap-2 md:flex-nowrap', !todo.overdue && 'md:overflow-hidden')}>
            {(needsWork || view === 'done') && (todo.status === 'open' || todo.status === 'done') ? (
              <TodoPriorityCheckbox
                priority={todo.priority}
                checked={todo.status === 'done'}
                ariaLabel={todo.status === 'done' ? t('reopenTodo', { title: todo.title }) : t('completeTodo', { title: todo.title })}
                disabled={act.isPending}
                onCheckedChange={(checked) =>
                  act.mutate(
                    checked
                      ? { what: 'complete', todoId: todo.id, title: todo.title, dueOn: todo.dueOn, timeZone: todo.timeZone, recurrence: todo.recurrence }
                      : { what: 'reopen', todoId: todo.id },
                  )
                }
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
              onClick={() => {
                setSelected(todo.id);
                if (view !== 'trash') setEditing(todo.id);
              }}
            >
              {todo.title}
            </button>
            <PriorityBadge priority={todo.priority} />
            {todo.tags.map((tag) => (
              <Button
                key={tag}
                type="button"
                variant={tagFilter === tag ? 'secondary' : 'outline'}
                size="sm"
                data-testid="todo-tag-chip"
                aria-label={t('tagShow', { tag })}
                onClick={() => {
                  setTagFilter((current) => (current === tag ? '' : tag));
                  setSelected(null);
                }}
                className="h-auto shrink-0 rounded-full px-2 py-0.5 text-xs font-normal"
              >
                #{tag}
              </Button>
            ))}
            {todo.steps.total > 0 && (
              <span className="shrink-0 text-xs text-subtle-foreground tabular-nums" aria-label={t('stepsDone', { done: String(todo.steps.done), total: String(todo.steps.total) })}>
                {todo.steps.done}/{todo.steps.total}
              </span>
            )}
            <TodoSourceBadge sourceNote={todo.sourceNote} slug={slug} />
            {todo.tainted && (
              <Badge variant="proposal" title={t('taintedTodoHint')} data-testid="todo-tainted-badge">
                {t('proposalMark')}
              </Badge>
            )}
            <TodoRecurrenceBadge recurrence={todo.recurrence} />
            {needsWork && todo.status === 'open' && writer && (
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  className="max-md:min-h-11"
                  onClick={() => {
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
                    disabled={untimeblockMutation.isPending}
                    onClick={() => untimeblockMutation.mutate({ todoId: todo.id, revision: todo.revision, title: todo.title })}
                    data-testid="todo-untimeblock-btn"
                  >
                    {t('timeblock.clear')}
                  </Button>
                )}
              </div>
            )}
            {needsWork && todo.status === 'open' && todo.overdue && (
              <div className="flex flex-wrap items-center gap-1" data-testid="todo-overdue-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={reschedule.isPending}
                  onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: freshTomorrow() })}
                  data-testid="todo-reschedule-tomorrow"
                >
                  {t('reschedule.tomorrow')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={reschedule.isPending}
                  onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: freshNextMonday() })}
                  data-testid="todo-reschedule-next-monday"
                >
                  {t('reschedule.nextMonday')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={reschedule.isPending}
                  onClick={() => setReschedulePrompt({ todoIds: [todo.id], bulk: false, dueOn: freshTomorrow() })}
                  data-testid="todo-reschedule-pick"
                >
                  {t('reschedule.pickDate')}
                </Button>
              </div>
            )}
            {todo.status === 'handed_over' && todo.taskId && (
              <Link to="/o/$slug/tasks/$id" params={{ slug, id: todo.taskId }} data-testid="todo-handed-over" className="text-xs text-link hover:underline">
                <Badge variant="secondary">{t('handedOver')}</Badge> {t('openTask')}
              </Link>
            )}
            {view === 'done' && todo.doneAt && <span className="text-xs text-subtle-foreground">{t('doneOn', { at: f.dateTime(todo.doneAt) })}</span>}
            {view === 'open' && (
              <span className="flex gap-1">
                <Button type="button" variant="ghost" size="sm" disabled={!up || act.isPending} aria-label={t('moveUp', { title: todo.title })} onClick={() => up && act.mutate({ what: 'reorder', todoId: todo.id, ...up })}>
                  ↑
                </Button>
                <Button type="button" variant="ghost" size="sm" disabled={!down || act.isPending} aria-label={t('moveDown', { title: todo.title })} onClick={() => down && act.mutate({ what: 'reorder', todoId: todo.id, ...down })}>
                  ↓
                </Button>
              </span>
            )}
            {view === 'trash' && (
              <Button type="button" variant="outline" size="sm" disabled={act.isPending} onClick={() => act.mutate({ what: 'restore', todoId: todo.id })}>
                {t('restore')}
              </Button>
            )}
          </div>
        </div>
        <div role="cell" className="px-2 py-1.5 whitespace-nowrap">
          <div className="flex items-center gap-1">
            {todo.dueOn ? <DueChip todo={todo} /> : <span className="text-xs text-subtle-foreground">{t('table.noDate')}</span>}
            {writer && todo.status === 'open' && (
              <Popover
                open={isEditingDue}
                onOpenChange={(open) => {
                  if (open) setInlineDeadlineId(null);
                  setInlineDueId(open ? todo.id : null);
                }}
              >
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t('dueOnFor', { title: todo.title })}
                      data-testid="todo-inline-due-trigger"
                      className="text-muted-foreground opacity-70 hover:opacity-100 max-md:min-h-11 max-md:min-w-11"
                    />
                  }
                >
                  <ProjectIcon name="calendar" className="size-3.5" />
                </PopoverTrigger>
                <PopoverContent className="w-auto p-2" align="end">
                  <div className="flex items-center gap-1">
                    <DateInput
                      value={todo.dueOn ?? ''}
                      onChange={(next) => {
                        quickUpdate.mutate({ todoId: todo.id, dueOn: next || null });
                      }}
                      aria-label={t('dueOnFor', { title: todo.title })}
                      className="w-36"
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={common('close')}
                      onClick={() => setInlineDueId(null)}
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
        <div role="cell" className="hidden px-2 py-1.5 whitespace-nowrap sm:block">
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
                      onChange={(next) => {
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
                        aria-label={t('deadlineClear')}
                        onClick={() => quickUpdate.mutate({ todoId: todo.id, deadlineDate: null })}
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
        <div role="cell" className="hidden px-2 py-1.5 whitespace-nowrap md:block">
          {view === 'upcoming' && todo.status === 'open' ? (
            <div className="flex items-center gap-1" data-testid="todo-upcoming-move">
              {todo.dueOn && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={reschedule.isPending}
                    aria-label={t('upcoming.prevDay', { title: todo.title })}
                    onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, -1) })}
                    data-testid="todo-move-prev-day"
                  >
                    ‹
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={reschedule.isPending}
                    aria-label={t('upcoming.nextDay', { title: todo.title })}
                    onClick={() => reschedule.mutate({ todoIds: [todo.id], dueOn: addTodoLocalDays(todo.dueOn!, 1) })}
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
                disabled={reschedule.isPending}
                onChange={(e) => {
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
              className="h-auto gap-1.5 rounded-full px-2 py-0.5 text-xs text-subtle-foreground"
            >
              <span className={cn('size-2 rounded-full', LIST_COLOR_DOT[todoList.color ?? 'slate'])} aria-hidden="true" />
              <span className="max-w-28 truncate">{todoList.name}</span>
            </Button>
          ) : (
            <span className="text-xs text-subtle-foreground">{t('listInbox')}</span>
          )}
        </div>
      </div>,
      ...(editing === todo.id
        ? [
            <div role="row" key={`${todo.id}:editor`} className="border-b border-border/60 bg-muted/20">
              <div role="cell" className="px-4 pb-3">
                <EditorFor id={todo.id} lists={personalLists} onClose={() => setEditing((current) => (current === todo.id ? null : current))} />
              </div>
            </div>,
          ]
        : []),
    ];
  };

  const renderGroupItems = (groupTodosList: readonly TodoSummary[], groupTasksList: readonly MyWorkTask[] = []) => {
    if (layoutMode === 'list') {
      return (
        <ul className="divide-y" data-testid="my-work-list">
          {groupTodosList.map((todo) => row(todo, groupTodosList))}
          {groupTasksList.map((task) => (
            <TaskRow key={task.id} task={task} slug={slug} chart={chart.data} projectsActive={projectsActive} />
          ))}
        </ul>
      );
    }
    return (
      <div className="overflow-x-auto">
        <div role="table" className="w-full text-sm" data-testid="my-work-table">
          <div role="rowgroup">
            <div
              role="row"
              className={cn(MY_WORK_TABLE_GRID, 'border-b border-border bg-muted/35 text-left text-xs font-medium text-subtle-foreground')}
            >
              <div role="columnheader" className="px-3 py-2 font-medium">{t('table.colTask')}</div>
              <div role="columnheader" className="px-3 py-2 font-medium whitespace-nowrap">{t('table.colDueOn')}</div>
              <div role="columnheader" className="hidden px-3 py-2 font-medium whitespace-nowrap sm:block">{t('table.colDeadline')}</div>
              <div role="columnheader" className="hidden px-3 py-2 font-medium whitespace-nowrap md:block">{t('table.colList')}</div>
            </div>
          </div>
          <div role="rowgroup">
            {groupTodosList.flatMap((todo) => tableRowsForTodo(todo, groupTodosList))}
            {groupTasksList.map((task) => (
              <TaskTableRow key={task.id} task={task} slug={slug} chart={chart.data} projectsActive={projectsActive} />
            ))}
          </div>
        </div>
      </div>
    );
  };

  const renderInlineDayQuickAdd = (bucketDay: string) => {
    if (!writer) return null;
    if (inlineAddDay === bucketDay) {
      return (
        <div className="border-t border-border/60 p-3" data-testid={`day-bucket-quick-add-form-${bucketDay}`}>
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
            onCreated={() => setInlineAddDay(null)}
          />
        </div>
      );
    }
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

  const hasFilters = tagFilter !== '' || priorityFilter !== null || effectiveProjectFilter !== '';
  const clearFilters = () => {
    setTagFilter('');
    setPriorityFilter(null);
    setProjectFilter('');
    setSelected(null);
  };

  const overdueBulkBar = needsWork && overduePersonalTodos.length > 0 && (
    <Alert className="border-destructive/30 bg-muted/35" data-testid="overdue-bulk-bar">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-destructive">{t('reschedule.bulkTitle', { count: overduePersonalTodos.length })}</p>
          <p className="text-subtle-foreground">{t('reschedule.bulkHint')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="destructive"
            size="sm"
            loading={reschedule.isPending}
            disabled={reschedule.isPending}
            aria-label={t('reschedule.todayAria')}
            onClick={() => reschedule.mutate({ todoIds: overduePersonalTodos.map((item) => item.id), dueOn: freshToday(), bulk: true })}
            data-testid="bulk-reschedule-today"
          >
            {t('reschedule.today')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reschedule.isPending}
            onClick={() => reschedule.mutate({ todoIds: overduePersonalTodos.map((item) => item.id), dueOn: freshTomorrow(), bulk: true })}
            data-testid="bulk-reschedule-tomorrow"
          >
            {t('reschedule.tomorrow')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={reschedule.isPending}
            onClick={() => reschedule.mutate({ todoIds: overduePersonalTodos.map((item) => item.id), dueOn: freshNextMonday(), bulk: true })}
            data-testid="bulk-reschedule-next-monday"
          >
            {t('reschedule.nextMonday')}
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            disabled={reschedule.isPending}
            onClick={() => setReschedulePrompt({ todoIds: overduePersonalTodos.map((item) => item.id), bulk: true, dueOn: freshTomorrow() })}
            data-testid="bulk-reschedule-overdue"
          >
            {t('reschedule.bulkButton')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );

  const upcomingHasAnyItems =
    upcoming !== null &&
    (upcoming.overdueTodos.length > 0 || upcoming.overdueTasks.length > 0 || upcoming.days.some((d) => d.todos.length > 0 || d.tasks.length > 0));

  const splitRailDay = selectedDayFilter ?? today;
  const splitRailItems = calendarItemsByDay[splitRailDay] ?? [];
  const showSplitCalendar = splitCalendarOpen && view !== 'calendar' && needsWork;

  return (
    <div className="space-y-3 px-4 pb-6 md:px-6" data-testid="my-work-workspace">
      <header
        data-testid="my-work-header"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <h1 className="truncate text-lg font-semibold tracking-tight text-foreground">{t('title')}</h1>
          <div
            role="group"
            aria-label={t('layout.label')}
            className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5"
            data-testid="my-work-layout-toggle"
          >
            <Button
              type="button"
              size="xs"
              variant={layoutMode === 'table' ? 'secondary' : 'ghost'}
              aria-pressed={layoutMode === 'table'}
              data-testid="my-work-layout-table"
              onClick={() => setLayoutMode('table')}
              className="gap-1.5 max-md:min-h-11"
            >
              <ProjectIcon name="board" className="size-3.5" />
              {t('layout.table')}
            </Button>
            <Button
              type="button"
              size="xs"
              variant={layoutMode === 'list' ? 'secondary' : 'ghost'}
              aria-pressed={layoutMode === 'list'}
              data-testid="my-work-layout-list"
              onClick={() => setLayoutMode('list')}
              className="gap-1.5 max-md:min-h-11"
            >
              <ProjectIcon name="list" className="size-3.5" />
              {t('layout.list')}
            </Button>
          </div>
          <Button
            type="button"
            size="xs"
            variant={splitCalendarOpen ? 'secondary' : 'outline'}
            aria-pressed={splitCalendarOpen}
            data-testid="my-work-split-calendar-toggle"
            onClick={() => setSplitCalendarOpen(!splitCalendarOpen)}
            className="gap-1.5 max-md:min-h-11"
          >
            <ProjectIcon name="calendar" className="size-3.5" />
            {t('layout.splitCalendar')}
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MyWorkVyPlannerTrigger
            slug={slug}
            open={vyOpen}
            onToggle={() => setVyOpen((v) => !v)}
            buttonRef={vyTriggerRef}
          />
          {writer && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="my-work-ics-feed-btn"
                className="max-md:min-h-11"
                onClick={() => setFeedDialogOpen(true)}
              >
                {t('feed.button')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="my-work-import-csv-btn"
                className="max-md:min-h-11"
                onClick={() => setImportOpen(true)}
              >
                {t('import.button')}
              </Button>
            </>
          )}
        </div>
      </header>
      <MyWorkVyPlannerPanel
        slug={slug}
        open={vyOpen}
        viewerTz={viewerTz}
        triggerRef={vyTriggerRef}
        onClose={() => setVyOpen(false)}
      />
      <div className="grid gap-4 md:grid-cols-[176px_minmax(0,1fr)] md:items-start">
        <aside aria-label={t('listsTitle')} data-testid="my-work-lists-sidebar" className="space-y-2">
          <div className="flex items-center justify-between px-1">
            {/* Capitals kept: a one-word caption (#6147). */}
            <h2 className="text-xs font-medium tracking-wide text-subtle-foreground uppercase">{t('listsTitle')}</h2>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="new-list-button"
              onClick={() => setListDialog({ mode: 'create', list: null })}
            >
              <ProjectIcon name="plus" className="size-3.5" />
              {t('newList')}
            </Button>
          </div>
          <nav className="flex flex-wrap gap-1.5 md:flex-col md:gap-1" aria-label={t('listsTitle')}>
            <Button
              type="button"
              variant={effectiveListFilter === 'all' ? 'secondary' : 'ghost'}
              size="sm"
              data-testid="list-nav-all"
              aria-current={effectiveListFilter === 'all' ? 'page' : undefined}
              onClick={() => {
                setListFilter('all');
                setSelected(null);
                setEditing(null);
              }}
              className="justify-between md:w-full"
            >
              <span className="truncate">{t('listAll')}</span>
            </Button>
            <Button
              type="button"
              variant={effectiveListFilter === 'inbox' ? 'secondary' : 'ghost'}
              size="sm"
              data-testid="list-nav-inbox"
              aria-current={effectiveListFilter === 'inbox' ? 'page' : undefined}
              onClick={() => {
                setListFilter('inbox');
                setSelected(null);
                setEditing(null);
              }}
              className="justify-between gap-2 md:w-full"
            >
              <span className="truncate">{t('listInbox')}</span>
              {listsQuery.data && <span className="text-xs text-subtle-foreground">{listsQuery.data.inboxCount}</span>}
            </Button>
            {personalLists.map((item) => (
              <div key={item.id} className="flex items-center gap-1 md:w-full">
                <Button
                  type="button"
                  variant={effectiveListFilter === item.id ? 'secondary' : 'ghost'}
                  size="sm"
                  data-testid="list-nav-item"
                  aria-current={effectiveListFilter === item.id ? 'page' : undefined}
                  onClick={() => {
                    setListFilter(item.id);
                    setSelected(null);
                    setEditing(null);
                  }}
                  className="min-w-0 flex-1 justify-between gap-2"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className={cn('size-2.5 shrink-0 rounded-full', LIST_COLOR_DOT[item.color ?? 'slate'])} aria-hidden="true" />
                    <span className="truncate">{item.name}</span>
                  </span>
                  <span className="text-xs text-subtle-foreground">{item.openCount}</span>
                </Button>
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  data-testid="list-edit-button"
                  aria-label={`${t('editList')}: ${item.name}`}
                  onClick={() => setListDialog({ mode: 'edit', list: item })}
                >
                  <ProjectIcon name="edit" className="size-3.5" />
                </Button>
              </div>
            ))}
          </nav>
        </aside>

        <div className={cn('min-w-0', showSplitCalendar ? 'grid gap-4 xl:grid-cols-[minmax(0,1fr)_300px] xl:items-start' : '')}>
        <div className="min-w-0 space-y-3">
          {activeList && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-2" data-testid="selected-list-header">
              <div className="flex min-w-0 items-center gap-2">
                <span className={cn('size-3 shrink-0 rounded-full', LIST_COLOR_DOT[activeList.color ?? 'slate'])} aria-hidden="true" />
                <h2 className="truncate text-base font-medium text-foreground">{activeList.name}</h2>
              </div>
              <Button type="button" size="sm" variant="outline" data-testid="edit-selected-list-button" onClick={() => setListDialog({ mode: 'edit', list: activeList })}>
                <ProjectIcon name="edit" className="size-3.5" />
                {t('editList')}
              </Button>
            </div>
          )}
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
                  to="/o/$slug/agents"
                  params={{ slug }}
                  className="rounded font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  {t('openOrgChart')}
                </Link>
              </AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Tabs
              value={view}
              onValueChange={(value) => {
                setView(value as MyWorkTab);
                setSelected(null);
                setEditing(null);
              }}
            >
              <TabsList className="h-auto max-w-full flex-wrap justify-start">
                <TabsTrigger value="open" data-testid="my-work-tab-open" className="max-md:min-h-11">
                  {t('viewOpen')}
                </TabsTrigger>
                <TabsTrigger value="upcoming" data-testid="my-work-tab-upcoming" className="max-md:min-h-11">
                  {t('viewUpcoming')}
                </TabsTrigger>
                <TabsTrigger value="calendar" data-testid="my-work-tab-calendar" className="max-md:min-h-11">
                  {t('viewCalendar')}
                </TabsTrigger>
                <TabsTrigger value="done" data-testid="my-work-tab-done" className="max-md:min-h-11">
                  {t('viewDone')}
                </TabsTrigger>
                <TabsTrigger value="trash" data-testid="my-work-tab-trash" className="max-md:min-h-11">
                  {t('viewTrash')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
            <div className="flex flex-wrap items-center gap-2">
              {view === 'calendar' && (
                <div className="flex flex-wrap items-center gap-2" data-testid="calendar-controls">
                  <div role="group" aria-label={t('viewCalendar')} className="inline-flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant={calendarMode === 'day' ? 'secondary' : 'outline'}
                      aria-pressed={calendarMode === 'day'}
                      onClick={() => setCalendarMode('day')}
                      data-testid="calendar-mode-day"
                      className="max-md:min-h-11"
                    >
                      {t('calendar.dayMode')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={calendarMode === 'week' ? 'secondary' : 'outline'}
                      aria-pressed={calendarMode === 'week'}
                      onClick={() => setCalendarMode('week')}
                      data-testid="calendar-mode-week"
                      className="max-md:min-h-11"
                    >
                      {t('calendar.weekMode')}
                    </Button>
                  </div>
                  <div className="inline-flex items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setCalendarAnchor((cur) => addTodoLocalDays(cur, calendarMode === 'day' ? -1 : -7))}
                      data-testid="calendar-prev"
                      className="max-md:min-h-11"
                    >
                      {t('calendar.prev')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setCalendarAnchor(today)}
                      data-testid="calendar-today"
                      className="max-md:min-h-11"
                    >
                      {t('calendar.today')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setCalendarAnchor((cur) => addTodoLocalDays(cur, calendarMode === 'day' ? 1 : 7))}
                      data-testid="calendar-next"
                      className="max-md:min-h-11"
                    >
                      {t('calendar.next')}
                    </Button>
                  </div>
                  {writer && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => setFeedDialogOpen(true)}
                      data-testid="calendar-ics-feed-btn"
                      className="max-md:min-h-11"
                    >
                      {t('feed.shortButton')}
                    </Button>
                  )}
                </div>
              )}
              {view === 'upcoming' && (
                <div role="group" aria-label={t('upcoming.rangeLabel')} className="inline-flex items-center gap-1" data-testid="upcoming-range-toggle">
                  <Button
                    type="button"
                    size="sm"
                    variant={horizon === 7 ? 'secondary' : 'outline'}
                    aria-pressed={horizon === 7}
                    onClick={() => setHorizon(7)}
                    data-testid="upcoming-range-7"
                  >
                    {t('upcoming.days7')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={horizon === 30 ? 'secondary' : 'outline'}
                    aria-pressed={horizon === 30}
                    onClick={() => setHorizon(30)}
                    data-testid="upcoming-range-30"
                  >
                    {t('upcoming.days30')}
                  </Button>
                </div>
              )}
              <Label htmlFor="my-work-priority-filter" className="sr-only">
                {t('priorityFilter')}
              </Label>
              <NativeSelect
                id="my-work-priority-filter"
                aria-label={t('priorityFilter')}
                data-testid="my-work-priority-filter"
                value={priorityFilter === null ? '' : String(priorityFilter)}
                onChange={(e) => {
                  setPriorityFilter(e.target.value ? (Number(e.target.value) as TodoPriority) : null);
                  setSelected(null);
                }}
                className="h-9 w-36 text-xs sm:h-8"
              >
                <NativeSelectOption value="">{t('allPriorities')}</NativeSelectOption>
                {TODO_PRIORITIES.map((p) => (
                  <NativeSelectOption key={p} value={String(p)}>
                    {t(`priorities.p${p}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {view === 'open' && (
                <>
                  <Label htmlFor="my-work-sort" className="sr-only">
                    {t('sortLabel')}
                  </Label>
                  <NativeSelect
                    id="my-work-sort"
                    aria-label={t('sortLabel')}
                    data-testid="my-work-sort"
                    value={sortMode}
                    onChange={(e) => {
                      setSortMode(e.target.value as TodoListSort);
                      setSelected(null);
                    }}
                    className="h-9 w-36 text-xs sm:h-8"
                  >
                    <NativeSelectOption value="manual">{t('sortManual')}</NativeSelectOption>
                    <NativeSelectOption value="priority">{t('sortPriority')}</NativeSelectOption>
                  </NativeSelect>
                </>
              )}
              {needsWork && effectiveListFilter === 'all' && projectsActive && projectOptions.length > 0 && (
                <div className="flex min-w-44 items-center gap-2">
                  <Label htmlFor="my-work-project-filter" className="sr-only">
                    {t('projectFilter')}
                  </Label>
                  <NativeSelect
                    id="my-work-project-filter"
                    aria-label={t('projectFilter')}
                    data-testid="my-work-project-filter"
                    value={effectiveProjectFilter}
                    onChange={(e) => {
                      setProjectFilter(e.target.value);
                      setSelected(null);
                      setEditing(null);
                    }}
                    className="h-9 w-full text-xs sm:h-8"
                  >
                    <NativeSelectOption value="">{t('allProjects')}</NativeSelectOption>
                    {projectOptions.map((project) => (
                      <NativeSelectOption key={project.id} value={project.id}>
                        {project.name}
                      </NativeSelectOption>
                    ))}
                    <NativeSelectOption value="none">{t('noProject')}</NativeSelectOption>
                  </NativeSelect>
                </div>
              )}
              {hasFilters && (
                <Button type="button" size="sm" variant="ghost" data-testid="clear-filters-button" onClick={clearFilters} className="h-9 px-2 text-xs sm:h-8">
                  {t('clearFilters')}
                </Button>
              )}
            </div>
          </div>
          {tagChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="my-work-tag-bar">
              {tagChips.map(({ tag, count }) => (
                <Button
                  key={tag}
                  type="button"
                  size="sm"
                  variant={tagFilter === tag ? 'secondary' : 'outline'}
                  data-testid={`tag-filter-${tag}`}
                  aria-pressed={tagFilter === tag}
                  onClick={() => {
                    setTagFilter((current) => (current === tag ? '' : tag));
                    setSelected(null);
                  }}
                  className="h-auto rounded-full px-2.5 py-0.5 text-xs"
                >
                  #{tag} ({count})
                </Button>
              ))}
              {tagFilter && (
                <Button type="button" size="sm" variant="ghost" onClick={() => setTagFilter('')} className="h-auto px-2 py-0.5 text-xs">
                  {t('clearTagFilter', { tag: tagFilter })}
                </Button>
              )}
            </div>
          )}
          {(view === 'open' || view === 'upcoming') && (
            <div className="space-y-2">
              <MyWorkDayStrip
                today={today}
                weekAnchor={weekAnchor}
                selectedDay={selectedDayFilter}
                countsByDay={dayStripCounts}
                locale={locale}
                onWeekAnchorChange={setWeekAnchor}
                onSelectDay={(day) => {
                  if (view === 'upcoming') {
                    setSelectedDayFilter((cur) => (cur === day ? null : day));
                    if (typeof document !== 'undefined') {
                      document.querySelector(`[data-testid="upcoming-day-${day}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    }
                  } else {
                    setSelectedDayFilter((cur) => (cur === day ? null : day));
                  }
                }}
                onTodayClick={() => {
                  setWeekAnchor(today);
                  if (view === 'upcoming') {
                    setSelectedDayFilter(null);
                    if (typeof document !== 'undefined') {
                      document.querySelector(`[data-testid="upcoming-day-${today}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    }
                  } else {
                    setSelectedDayFilter(null);
                  }
                }}
              />
              {selectedDayFilter && view === 'open' && (
                <div className="flex items-center justify-between gap-2 text-xs text-subtle-foreground" data-testid="day-strip-active-filter">
                  <span>{dayBucketHeading(selectedDayFilter)}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setSelectedDayFilter(null)}
                    data-testid="day-strip-clear-filter"
                  >
                    {t('dayStrip.clearDayFilter')}
                  </Button>
                </div>
              )}
            </div>
          )}
          {overdueBulkBar}
          {list.isPending || (view === 'calendar' && calendarQuery.isPending) ? (
            <ListSkeleton />
          ) : list.error || (view === 'calendar' && calendarQuery.error) ? (
            <ErrorText>{errorMessage(list.error ?? calendarQuery.error)}</ErrorText>
          ) : view === 'calendar' ? (
            <div className="space-y-4" data-testid="my-work-calendar-view">
              <p className="text-sm font-medium text-foreground" data-testid="calendar-range-label">
                {calendarMode === 'day'
                  ? t('calendar.rangeDayLabel', { day: f.date(calendarAnchor) })
                  : t('calendar.rangeWeekLabel', {
                      from: f.date(calendarRange.days[0] ?? calendarAnchor),
                      to: f.date(calendarRange.days[calendarRange.days.length - 1] ?? calendarAnchor),
                    })}
              </p>
              <div className={cn('grid gap-3', calendarMode === 'week' && 'md:grid-cols-2 lg:grid-cols-7')}>
                {calendarRange.days.map((day) => {
                  const items = calendarItemsByDay[day] ?? [];
                  const isToday = day === today;
                  return (
                    <Card
                      key={day}
                      data-testid={`calendar-day-${day}`}
                      className={cn('flex flex-col gap-2 p-3', isToday && 'border-primary/50')}
                    >
                      <div className="flex items-center justify-between gap-2 border-b pb-2">
                        <h2 className="text-xs font-semibold text-foreground">
                          {formatDayBucketWeekday(day, locale)} · {formatDayBucketShort(day, locale)}
                        </h2>
                        {isToday && <Badge variant="brand">{t('calendar.today')}</Badge>}
                      </div>
                      {items.length === 0 ? (
                        <p className="py-2 text-xs text-subtle-foreground">{t('calendar.emptyDay')}</p>
                      ) : (
                        <ul className="space-y-2">
                          {items.map((item) => {
                            const kindLabel =
                              item.source === 'todo'
                                ? t('calendar.todoLabel')
                                : item.source === 'meeting'
                                  ? t('calendar.meetingLabel')
                                  : item.kind === 'time_off'
                                    ? t('calendar.timeOffLabel')
                                    : item.kind === 'booking'
                                      ? t('calendar.bookingLabel')
                                      : item.title === null
                                        ? t('calendar.externalBusy')
                                        : t('calendar.busyBlock');
                            return (
                              <li
                                key={item.id}
                                data-testid={`calendar-item-${item.source}`}
                                className={cn(
                                  'space-y-1.5 rounded-md border p-2 text-xs',
                                  item.source === 'todo'
                                    ? 'border-primary/40 bg-primary/5'
                                    : item.source === 'meeting'
                                      ? 'border-border bg-secondary/40'
                                      : 'border-border bg-muted/40',
                                )}
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1">
                                  <span className="font-medium tabular-nums text-foreground">
                                    {item.startTime}-{item.endTime}
                                  </span>
                                  <Badge variant={item.source === 'todo' ? 'brand' : 'outline'}>
                                    {kindLabel}
                                  </Badge>
                                </div>
                                <p className="font-medium text-foreground">
                                  {item.title ?? t('calendar.externalBusy')}
                                </p>
                                {item.todo && writer && (
                                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className="max-md:min-h-11"
                                      data-testid={`calendar-edit-timeblock-${item.todo.id}`}
                                      onClick={() => {
                                        timeblockMutation.reset();
                                        untimeblockMutation.reset();
                                        setTimeblockPrompt({
                                          todo: item.todo!,
                                          dueOn: item.todo!.dueOn ?? day,
                                          dueTime: item.todo!.dueTime ?? item.startTime,
                                          durationMinutes: item.todo!.durationMinutes ?? 30,
                                        });
                                      }}
                                    >
                                      {t('timeblock.button')}
                                    </Button>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="ghost"
                                      className="max-md:min-h-11"
                                      disabled={untimeblockMutation.isPending}
                                      data-testid={`calendar-untimeblock-${item.todo.id}`}
                                      onClick={() =>
                                        untimeblockMutation.mutate({
                                          todoId: item.todo!.id,
                                          revision: item.todo!.revision,
                                          title: item.todo!.title,
                                        })
                                      }
                                    >
                                      {t('timeblock.clear')}
                                    </Button>
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </Card>
                  );
                })}
              </div>

              <section aria-labelledby="calendar-unscheduled-heading" data-testid="calendar-unscheduled-queue" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 id="calendar-unscheduled-heading" className="text-sm font-medium text-foreground">
                    {t('calendar.unscheduledTitle')} <span className="text-subtle-foreground tabular-nums">({unscheduledTodos.length})</span>
                  </h2>
                  {unscheduledTodos.length > 0 && writer && (
                    <span className="text-xs text-subtle-foreground">{t('calendar.pickSlotHint')}</span>
                  )}
                </div>
                <Card className="block p-0">
                  {unscheduledTodos.length === 0 ? (
                    <p className="px-4 py-3 text-xs text-subtle-foreground">{t('calendar.unscheduledEmpty')}</p>
                  ) : (
                    <ul className="divide-y">
                      {unscheduledTodos.map((todo) => (
                        <li
                          key={todo.id}
                          data-testid={`calendar-unscheduled-${todo.id}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5"
                        >
                          <div className="min-w-0 flex-1 space-y-1">
                            <p className="truncate text-sm font-medium text-foreground">{todo.title}</p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <PriorityBadge priority={todo.priority} />
                              <DueChip todo={todo} />
                            </div>
                          </div>
                          {writer && (
                            <div className="flex flex-wrap items-center gap-1">
                              {TODO_DURATION_PRESETS.map((minutes) => (
                                <Button
                                  key={minutes}
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="max-md:min-h-11"
                                  disabled={timeblockMutation.isPending}
                                  data-testid={`calendar-quick-preset-${todo.id}-${minutes}`}
                                  onClick={() =>
                                    timeblockMutation.mutate({
                                      todoId: todo.id,
                                      revision: todo.revision,
                                      dueOn: todo.dueOn ?? calendarAnchor,
                                      dueTime: todo.dueTime ?? '09:00',
                                      durationMinutes: minutes,
                                    })
                                  }
                                >
                                  {t('calendar.minutesShort', { minutes })}
                                </Button>
                              ))}
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                className="max-md:min-h-11"
                                data-testid={`calendar-open-timeblock-${todo.id}`}
                                onClick={() => {
                                  timeblockMutation.reset();
                                  untimeblockMutation.reset();
                                  setTimeblockPrompt({
                                    todo,
                                    dueOn: todo.dueOn ?? calendarAnchor,
                                    dueTime: todo.dueTime ?? '09:00',
                                    durationMinutes: todo.durationMinutes ?? 30,
                                  });
                                }}
                              >
                                {t('timeblock.button')}
                              </Button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </Card>
              </section>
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
              <div className="space-y-2.5" data-testid="my-work-upcoming-agenda">
                {(upcoming.overdueTodos.length > 0 || upcoming.overdueTasks.length > 0) && (
                  <section aria-labelledby="upcoming-group-overdue" data-testid="upcoming-group-overdue">
                    <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                      <h2 id="upcoming-group-overdue" className="text-sm font-medium text-destructive">
                        {t('groups.overdue')} <span className="text-subtle-foreground tabular-nums">({upcoming.overdueTodos.length + upcoming.overdueTasks.length})</span>
                      </h2>
                      {upcoming.overdueTodos.length > 0 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={reschedule.isPending}
                          aria-label={t('reschedule.todayAria')}
                          onClick={() => reschedule.mutate({ todoIds: upcoming.overdueTodos.map((item) => item.id), dueOn: freshToday(), bulk: true })}
                          className="text-destructive hover:text-destructive max-md:min-h-11"
                        >
                          {t('reschedule.today')}
                        </Button>
                      )}
                    </div>
                    <Card className="block p-0">
                      {renderGroupItems(upcoming.overdueTodos, upcoming.overdueTasks)}
                    </Card>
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
                        if (!id) return;
                        const draggedItem = filtered.todos.find((x) => x.id === id);
                        if (!draggedItem || draggedItem.dueOn === bucket.date) return;
                        reschedule.mutate({ todoIds: [id], dueOn: bucket.date });
                      }}
                    >
                      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                        <h2 id={`upcoming-day-${bucket.date}`} className="text-sm font-medium text-foreground">
                          {dayBucketHeading(bucket.date)} <span className="text-subtle-foreground tabular-nums">({count})</span>
                        </h2>
                        {isDropTarget && (
                          <Badge variant="secondary" data-testid="upcoming-drop-indicator">
                            {t('upcoming.dropHere')}
                          </Badge>
                        )}
                      </div>
                      <Card className={cn('block p-0 motion-safe:transition-colors', isDropTarget && 'bg-primary/5 ring-2 ring-primary/50')}>
                        {count === 0 ? (
                          inlineAddDay === bucket.date && writer ? (
                            <div className="p-3" data-testid={`day-bucket-quick-add-form-${bucket.date}`}>
                              <TodoQuickAddBar
                                listId={activeList ? activeList.id : null}
                                defaultDueOn={bucket.date}
                                lists={personalLists}
                                ariaLabel={t('inlineAdd.placeholderForDay', { day: f.date(bucket.date) })}
                                placeholder={t('inlineAdd.placeholderForDay', { day: f.date(bucket.date) })}
                                autoFocus
                                showInlineSubmit={false}
                                showHint={false}
                                testIdPrefix={`day-${bucket.date}`}
                                onCreated={() => setInlineAddDay(null)}
                              />
                            </div>
                          ) : (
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
                          <>
                            {renderGroupItems(bucket.todos, bucket.tasks)}
                            {renderInlineDayQuickAdd(bucket.date)}
                          </>
                        )}
                      </Card>
                    </section>
                  );
                })}
              </div>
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
            ) : (
              visibleSectionGroups.map((sec) => (
                <section
                  key={sec.id ?? 'unsectioned'}
                  aria-labelledby={sec.id ? `todo-section-${sec.id}` : undefined}
                  data-testid={sec.id ? `todo-section-${sec.id}` : 'todo-section-unsectioned'}
                  className="space-y-2"
                >
                  {(sec.name !== null || activeList.sections.length > 0) && (
                    <h3 id={sec.id ? `todo-section-${sec.id}` : undefined} className="text-sm font-medium text-foreground">
                      {sec.name ?? t('unsectioned')} <span className="text-subtle-foreground">({sec.items.length})</span>
                    </h3>
                  )}
                  <Card className="block p-0">
                    {sec.items.length > 0 && renderGroupItems(sec.items)}
                    {sec.id !== null && (
                      <div className={cn('p-3', sec.items.length > 0 && 'border-t')}>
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
                  </Card>
                </section>
              ))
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
            visibleGroups.map((g) => (
              <section key={g.id} aria-labelledby={`todo-group-${g.id}`} data-testid={`todo-group-${g.id}`}>
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                  <h2 id={`todo-group-${g.id}`} className={cn('text-sm font-medium', g.id === 'overdue' ? 'text-destructive' : 'text-foreground')}>
                    {t(`groups.${g.id}`)} <span className="text-subtle-foreground">({g.items.length + g.tasks.length})</span>
                  </h2>
                  {g.id === 'overdue' && g.items.length > 0 && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={reschedule.isPending}
                      aria-label={t('reschedule.todayAria')}
                      onClick={() => reschedule.mutate({ todoIds: g.items.map((item) => item.id), dueOn: freshToday(), bulk: true })}
                      className="text-destructive hover:text-destructive max-md:min-h-11"
                    >
                      {t('reschedule.today')}
                    </Button>
                  )}
                </div>
                <Card className="block p-0">
                  {renderGroupItems(g.items, g.tasks)}
                  {g.id === 'today' && renderInlineDayQuickAdd(today)}
                </Card>
              </section>
            ))
          ) : (
            <Card className="block p-0">
              {renderGroupItems(todos)}
            </Card>
          )}
          {(!effectiveProjectFilter || !needsWork) && todos.length >= LIST_LIMIT && <p className="text-xs text-subtle-foreground">{t('truncated', { count: String(LIST_LIMIT) })}</p>}
          {needsWork && effectiveListFilter === 'all' && work.data?.tasksTruncated && (
            <p className="text-xs text-subtle-foreground">
              {t('tasksTruncated')}{' '}
              <Link to="/o/$slug/tasks" params={{ slug }} search={{ filter: 'mine' }} className="text-link underline">
                {t('openTasks')}
              </Link>
            </p>
          )}
          {act.error && <ErrorText>{errorMessage(act.error)}</ErrorText>}
          {reschedule.error && <ErrorText>{errorMessage(reschedule.error)}</ErrorText>}
          {quickUpdate.error && <ErrorText>{errorMessage(quickUpdate.error)}</ErrorText>}
          {!timeblockPrompt && (timeblockMutation.error || untimeblockMutation.error) && (
            <ErrorText>{errorMessage(timeblockMutation.error ?? untimeblockMutation.error)}</ErrorText>
          )}
          <p className="text-xs text-subtle-foreground">{t('shortcuts')}</p>
        </div>
        {showSplitCalendar && (
          <aside
            aria-label={t('splitRail.title')}
            data-testid="my-work-split-calendar-rail"
            className="space-y-3 rounded-lg border border-border bg-card p-3"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border pb-2">
              <div className="min-w-0">
                <h2 className="truncate text-sm font-medium text-foreground">{t('splitRail.title')}</h2>
                <p className="text-xs text-subtle-foreground">{dayBucketHeading(splitRailDay)}</p>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setCalendarAnchor(splitRailDay);
                  setView('calendar');
                }}
                className="shrink-0 max-md:min-h-11"
              >
                {t('splitRail.openFullCalendar')}
              </Button>
            </div>
            {calendarQuery.isPending ? (
              <ListSkeleton rows={2} />
            ) : calendarQuery.error ? (
              <ErrorText>{errorMessage(calendarQuery.error)}</ErrorText>
            ) : splitRailItems.length === 0 ? (
              <p className="py-2 text-xs text-subtle-foreground">{t('splitRail.empty')}</p>
            ) : (
              <ul className="space-y-2">
                {splitRailItems.map((item) => (
                  <li
                    key={item.id}
                    className={cn(
                      'space-y-1 rounded-md border p-2 text-xs',
                      item.source === 'todo'
                        ? 'border-primary/40 bg-primary/5'
                        : item.source === 'meeting'
                          ? 'border-border bg-secondary/40'
                          : 'border-border bg-muted/40',
                    )}
                  >
                    <div className="font-medium tabular-nums text-foreground">
                      {item.startTime}-{item.endTime}
                    </div>
                    <p className="truncate text-foreground">{item.title ?? t('calendar.externalBusy')}</p>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}
        </div>
      </div>
      {listDialog && (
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
          if (!reschedulePrompt) return;
          reschedule.mutate({ todoIds: reschedulePrompt.todoIds, dueOn, bulk: reschedulePrompt.bulk });
        }}
      />
      <TimeblockDialog
        state={timeblockPrompt}
        pending={timeblockMutation.isPending || untimeblockMutation.isPending}
        error={timeblockMutation.error ?? untimeblockMutation.error}
        onChange={(patch) => setTimeblockPrompt((cur) => (cur ? { ...cur, ...patch } : cur))}
        onClose={() => {
          setTimeblockPrompt(null);
          timeblockMutation.reset();
          untimeblockMutation.reset();
        }}
        onSave={(v) => timeblockMutation.mutate(v)}
        onClear={(v) => untimeblockMutation.mutate(v)}
      />
      {writer && (
        <TodoFeedDialog
          open={feedDialogOpen}
          onOpenChange={setFeedDialogOpen}
        />
      )}
      {writer && (
        <NoteImportDialog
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
      )}
    </div>
  );
}
