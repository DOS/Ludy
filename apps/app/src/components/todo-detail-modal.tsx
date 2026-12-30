// SPDX-License-Identifier: AGPL-3.0-only
// Wave 14C Slice 3 (#6951): Todoist-inspired centered 2-column Task Detail Modal for personal to-dos.
// Left column holds primary content (title, description, subtasks checklist, linked notes/records, actions);
// right column holds metadata (list/section, scheduled date/time, hard deadline, priority, tags, reminder,
// recurrence, and timeblock trigger). Replaces the inline expanding row form without shifting table/list rows.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  TODO_PRIORITIES,
  normalizeTodoRecurrence,
  type NoteLinkTargetInput,
  type Todo,
  type TodoListSummary,
  type TodoPriority,
  type TodoRecurrence,
  type TodoReminder,
  type TodoStep,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isModuleOff } from '../lib/errors.ts';
import {
  TODO_REMINDER_MODES,
  TODO_REMINDER_PRESET_MINUTES,
  computeReminderPreset,
  effectiveTodoTimeZone,
  formatInstantInTimeZone,
  handOverDescription,
  initialTodoReminderState,
  projectInstantToLocal,
  resolveTodoReminder,
  todoRecurrenceEqual,
  type TodoReminderMode,
} from '../lib/my-work.ts';
import { isOptimisticTodoId, isTodoOptimisticDirty, subscribeTodoOptimisticState } from '../lib/my-work-optimistic.ts';
import { parseTags } from '../lib/notes.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { toast } from '../lib/toast.ts';
import { buildGoogleCalendarTodoUrl, downloadSingleTodoIcs } from '../lib/todo-calendar-export.ts';
import { DateInput } from './date-input.tsx';
import { NoteLinks, RecordLinkAdder } from './note-links.tsx';
import { refreshProjectQueries } from './project-task-dialog.tsx';
import { TimeInput } from './time-input.tsx';
import { ErrorText, ListSkeleton } from './ui.tsx';

function refreshTodoQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.notes.todos.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.calendar.get.key() });
}

function toastWithUndo(
  said: string,
  undone: string,
  inverse: () => Promise<unknown>,
  labels: { undo: string; failed: (reason: string) => string },
) {
  const undo = async () => {
    try {
      await inverse();
      toast(undone);
    } catch (error) {
      toast(labels.failed(errorMessage(error)), 'error');
    } finally {
      refreshTodoQueries();
    }
  };
  toast(said, 'success', { action: { label: labels.undo, run: () => void undo() } });
}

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
      refreshTodoQueries();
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
  const submit = (event: FormEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (positionId && title.trim() && !handOver.isPending) handOver.mutate({ positionId, projectId, title, description });
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        title={disabled ? t('handOverSaveFirst') : undefined}
        onClick={() => onOpenChange(true)}
        data-testid="todo-hand-over"
        className="max-md:min-h-11"
      >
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
            <NativeSelect
              required
              className="mt-1 w-full"
              value={positionId}
              onChange={(e) => setPositionId(e.target.value)}
              data-testid="hand-over-position"
            >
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
              <NativeSelect
                className="mt-1 w-full"
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                data-testid="hand-over-project"
              >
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
            {todo.dueOn === null
              ? t('handOverNoDue')
              : t('handOverDue', { due: todo.dueTime ? t('dueAt', { day: f.date(todo.dueOn), time: todo.dueTime }) : f.date(todo.dueOn) })}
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

export interface TodoDetailEditorProps {
  todo: Todo;
  lists: readonly TodoListSummary[];
  writer?: boolean;
  optimisticPending?: boolean | undefined;
  onClose: () => void;
  onOpenTimeblock?: (todo: TodoSummary) => void;
  renderRecurrenceField: (props: { value: TodoRecurrence | null; onChange: (next: TodoRecurrence | null) => void }) => ReactNode;
  renderSourceDetail: (props: { sourceNote: Todo['sourceNote']; slug: string }) => ReactNode;
}

/**
 * Centered 2-column Todoist-style Task Detail body. Exported directly for SSR tests and wrapped by TodoDetailModal.
 * Preserves data-testid="todo-editor" and all existing field selectors/accessible names for zero Playwright regressions.
 */
export function TodoDetailEditor({
  todo,
  lists,
  writer = true,
  optimisticPending = false,
  onClose,
  onOpenTimeblock,
  renderRecurrenceField,
  renderSourceDetail,
}: TodoDetailEditorProps) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale = rawLocale === 'en' ? 'en' : 'vi';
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
  const initialReminder = useMemo(() => initialTodoReminderState(todo), [todo]);
  const [remindMode, setRemindMode] = useState<TodoReminderMode>(initialReminder.mode);
  // Null until the user edits custom date/time or picks a preset, so switching activeTimeZone via dueOn re-projects todo.remindAt cleanly.
  const [remindCustomEdited, setRemindCustomEdited] = useState<{ date: string; time: string; presetIso: string | null } | null>(null);
  const [remindDateInvalid, setRemindDateInvalid] = useState(false);
  const [remindTimeInvalid, setRemindTimeInvalid] = useState(false);
  const [remindInputResetKey, setRemindInputResetKey] = useState(0);
  const [remindSubmitAttempted, setRemindSubmitAttempted] = useState(false);
  const remindSectionRef = useRef<HTMLDivElement>(null);
  const remindRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const remindLabelId = useId();
  const remindErrorId = useId();
  const remindZoneId = useId();
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') {
      titleRef.current?.focus();
      return;
    }
    const frame = requestAnimationFrame(() => titleRef.current?.focus());
    return () => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frame);
      }
    };
  }, []);

  const selectedList = lists.find((l) => l.id === listId);
  const availableSections = selectedList?.sections ?? [];
  const parsedTags = parseTags(
    tagsInput
      .split(',')
      .map((tag) => tag.trim().replace(/^#+/, ''))
      .join(','),
  );
  const activeTimeZone = effectiveTodoTimeZone(todo.timeZone, dueOn, todo.dueOn);
  const projectedInitialCustom =
    initialReminder.mode === 'custom' ? projectInstantToLocal(todo.remindAt, activeTimeZone) : { date: '', time: '' };
  const remindPresetIso = remindCustomEdited?.presetIso ?? null;
  const projectedPreset = remindPresetIso !== null ? projectInstantToLocal(remindPresetIso, activeTimeZone) : null;
  const remindCustomDate =
    projectedPreset !== null
      ? projectedPreset.date
      : remindCustomEdited !== null
        ? remindCustomEdited.date
        : projectedInitialCustom.date;
  const remindCustomTime =
    projectedPreset !== null
      ? projectedPreset.time
      : remindCustomEdited !== null
        ? remindCustomEdited.time
        : projectedInitialCustom.time;
  const remindFieldKey = String(remindInputResetKey);
  const remindOffDisabled = !dueOn && todo.remindAt === null;
  const effectiveRemindMode: TodoReminderMode = remindOffDisabled && remindMode === 'off' ? 'auto' : remindMode;
  const enabledRemindModes = TODO_REMINDER_MODES.filter((mode) => !(mode === 'off' && remindOffDisabled));
  const remindRawInvalid = effectiveRemindMode === 'custom' && (remindDateInvalid || remindTimeInvalid);
  const customMatchesInitial =
    initialReminder.mode === 'custom' &&
    remindPresetIso === null &&
    remindCustomDate === projectedInitialCustom.date &&
    remindCustomTime === projectedInitialCustom.time;
  const reminderDirty =
    effectiveRemindMode !== initialReminder.mode ||
    (effectiveRemindMode === 'custom' && (remindRawInvalid || !customMatchesInitial));
  const reminderDraft = {
    mode: effectiveRemindMode,
    customDate: remindCustomDate,
    customTime: remindCustomTime,
    presetIso: remindPresetIso,
  };
  const reminderCheck = resolveTodoReminder(reminderDraft, activeTimeZone, reminderDirty, new Date(), remindRawInvalid);
  const showLivePastError =
    effectiveRemindMode === 'custom' &&
    reminderDirty &&
    !remindRawInvalid &&
    remindCustomDate.trim() !== '' &&
    remindCustomTime.trim() !== '' &&
    !reminderCheck.ok &&
    reminderCheck.error === 'past';
  const visibleReminderError =
    !reminderCheck.ok && (remindSubmitAttempted || showLivePastError) ? reminderCheck.error : null;
  const reminderPresets = useMemo(
    () =>
      dueOn && dueTime
        ? TODO_REMINDER_PRESET_MINUTES.map((minutes) => ({
            minutes,
            preset: computeReminderPreset(dueOn, dueTime, activeTimeZone, minutes),
          })).filter(
            (
              entry,
            ): entry is {
              minutes: (typeof TODO_REMINDER_PRESET_MINUTES)[number];
              preset: NonNullable<ReturnType<typeof computeReminderPreset>>;
            } => entry.preset !== null,
          )
        : [],
    [dueOn, dueTime, activeTimeZone],
  );
  const reminderPresetNowMs = Date.now();
  const reminderModeLabel = (mode: TodoReminderMode) =>
    mode === 'off' ? t('remindModeOff') : mode === 'auto' ? t('remindModeAuto') : t('remindModeCustom');
  const reminderErrorMessage =
    visibleReminderError === 'missing'
      ? t('remindErrorMissing')
      : visibleReminderError === 'invalid'
        ? t('remindErrorInvalid')
        : visibleReminderError === 'past'
          ? t('remindErrorPast')
          : null;
  const remindDateHasError =
    visibleReminderError === 'past' ||
    (visibleReminderError === 'missing' && remindCustomDate.trim() === '') ||
    (visibleReminderError === 'invalid' && remindDateInvalid);
  const remindTimeHasError =
    visibleReminderError === 'past' ||
    (visibleReminderError === 'missing' && remindCustomTime.trim() === '') ||
    (visibleReminderError === 'invalid' && remindTimeInvalid);
  const selectRemindMode = (nextMode: TodoReminderMode) => {
    if (nextMode === 'off' && remindOffDisabled) return;
    setRemindMode(nextMode);
    setRemindSubmitAttempted(false);
    if (nextMode !== 'custom') {
      setRemindDateInvalid(false);
      setRemindTimeInvalid(false);
    }
  };
  const onRemindRadioKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentMode: TodoReminderMode) => {
    const pos = enabledRemindModes.indexOf(currentMode);
    if (pos < 0 || enabledRemindModes.length === 0) return;
    let nextPos: number | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextPos = (pos + 1) % enabledRemindModes.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
      nextPos = (pos - 1 + enabledRemindModes.length) % enabledRemindModes.length;
    else if (event.key === 'Home') nextPos = 0;
    else if (event.key === 'End') nextPos = enabledRemindModes.length - 1;
    if (nextPos === null) return;
    event.preventDefault();
    const nextMode = enabledRemindModes[nextPos]!;
    const refIndex = TODO_REMINDER_MODES.indexOf(nextMode);
    selectRemindMode(nextMode);
    remindRadioRefs.current[refIndex]?.focus();
  };
  const focusReminderErrorField = (error: 'missing' | 'invalid' | 'past') => {
    const container = remindSectionRef.current;
    if (!container) return;
    const focusTimeFirst =
      (error === 'missing' && remindCustomDate.trim() !== '' && remindCustomTime.trim() === '') ||
      (error === 'invalid' && !remindDateInvalid && remindTimeInvalid);
    const selector = focusTimeFirst ? '[data-testid="todo-remind-custom-time"]' : '[data-testid="todo-remind-custom-date"]';
    container.querySelector<HTMLInputElement>(selector)?.focus();
  };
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
    reminderDirty ||
    newStep.trim() !== '';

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
      reminder: TodoReminder | undefined;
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
        timeZone: effectiveTodoTimeZone(todo.timeZone, v.dueOn, todo.dueOn),
        ...(v.reminder !== undefined ? { reminder: v.reminder } : {}),
        ...(todoRecurrenceEqual(v.recurrence, todo.recurrence) ? {} : { recurrence: v.recurrence ? normalizeTodoRecurrence(v.recurrence) : null }),
      }),
    onSuccess: () => {
      refreshTodoQueries();
      onClose();
    },
  });

  const completeStop = useMutation({
    mutationFn: () => client.notes.todos.complete({ todoId: todo.id, stopSeries: true }),
    onSuccess: (done) => {
      refreshTodoQueries();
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
      refreshTodoQueries();
      onClose();
      toastWithUndo(
        t('deletedToast', { title: todo.title }),
        t('undoneToast', { title: todo.title }),
        () => clientForOrg(slug).notes.todos.restore({ todoId: todo.id }),
        {
          undo: common('undo'),
          failed: (reason) => common('undoFailed', { reason }),
        },
      );
    },
  });

  const linkAdd = useMutation({
    mutationFn: (target: NoteLinkTargetInput) => client.notes.todos.linkAdd({ todoId: todo.id, ...target }),
    onSuccess: () => {
      refreshTodoQueries();
      void queryClient.invalidateQueries({ queryKey: orpc.notes.panel.key() });
    },
  });

  const linkRemove = useMutation({
    mutationFn: (linkId: string) => client.notes.todos.linkRemove({ linkId }),
    onSuccess: () => {
      refreshTodoQueries();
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
    if (optimisticPending || save.isPending) return;
    if (!title.trim()) return;
    const resolvedReminder = resolveTodoReminder(reminderDraft, activeTimeZone, reminderDirty, new Date(), remindRawInvalid);
    if (!resolvedReminder.ok) {
      setRemindSubmitAttempted(true);
      focusReminderErrorField(resolvedReminder.error);
      return;
    }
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
      reminder: resolvedReminder.reminder,
    });
  };

  const hasTimeblock = todo.dueTime !== null && todo.durationMinutes !== null;
  const exportableTodo = {
    id: todo.id,
    title: title.trim() || todo.title,
    dueOn: dueOn || null,
    dueAt: dueOn === (todo.dueOn ?? '') && dueTime === (todo.dueTime ?? '') ? todo.dueAt : null,
    dueTime: dueOn && dueTime ? dueTime : null,
    durationMinutes: todo.durationMinutes,
    timeZone: todo.timeZone,
    details,
  };
  const openUrl = typeof window !== 'undefined' && window.location?.origin ? `${window.location.origin}/${slug}/my-work` : undefined;
  const googleCalendarUrl = todo.deletedAt === null ? buildGoogleCalendarTodoUrl(exportableTodo, { openUrl }) : null;

  return (
    <div data-testid="todo-editor" className="min-w-0">
      <form
        onSubmit={submit}
        className="flex flex-col md:flex-row"
        onKeyDown={(e) => {
          if (e.key === 'Escape' && e.currentTarget.contains(e.target as Node)) {
            onClose();
          }
        }}
      >
        {/* Left column: primary content */}
        <div
          data-testid="todo-detail-modal-main"
          className="flex min-w-0 flex-1 flex-col gap-4 p-5"
        >
          <div className="flex flex-wrap items-center gap-2 pr-8">
            <span className="text-xs font-medium text-subtle-foreground">
              {selectedList ? selectedList.name : t('listInbox')}
            </span>
            {todo.tainted && (
              <Badge variant="proposal" title={t('taintedTodoHint')} data-testid="todo-editor-tainted-badge">
                {t('proposalMark')}
              </Badge>
            )}
            {todo.taskId && (
              <Link
                to="/$slug/tasks/$id"
                params={{ slug, id: todo.taskId }}
                data-testid="todo-editor-handed-over-link"
                className="text-xs text-link hover:underline"
              >
                {t('handedOver')}
              </Link>
            )}
          </div>

          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldTitle')}</span>
            <Input
              ref={titleRef}
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="mt-1 text-sm font-medium"
            />
          </label>

          <label className="block text-xs">
            <span className="text-subtle-foreground">{t('fieldDetails')}</span>
            <Textarea
              rows={4}
              maxLength={10000}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
              className="mt-1"
            />
          </label>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-subtle-foreground">{t('checklist')}</legend>
            {steps.length > 0 && (
              <ul className="space-y-1.5">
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
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => setSteps(steps.filter((_, j) => j !== i))}
                    >
                      {t('removeStep')}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex gap-2">
              <Input
                aria-label={t('newStep')}
                placeholder={t('newStep')}
                maxLength={300}
                value={newStep}
                onChange={(e) => setNewStep(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    if (isImeComposing(e)) return;
                    e.preventDefault();
                    addStep();
                  }
                }}
                className="h-9 sm:h-8"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                onClick={addStep}
                disabled={!newStep.trim() || steps.length >= 50}
              >
                {t('addStep')}
              </Button>
            </div>
          </fieldset>

          {renderSourceDetail({ sourceNote: todo.sourceNote, slug })}

          <div className="space-y-2">
            <NoteLinks
              links={todo.links}
              slug={slug}
              onRemove={todo.deletedAt === null && !optimisticPending ? (linkId) => linkRemove.mutate(linkId) : undefined}
              removingId={linkRemove.isPending ? linkRemove.variables : undefined}
            />
            {linkRemove.error && <ErrorText>{errorMessage(linkRemove.error)}</ErrorText>}
            {todo.deletedAt === null && (
              <RecordLinkAdder
                existingLinks={todo.links}
                onAdd={(target) => linkAdd.mutateAsync(target)}
                adding={linkAdd.isPending || optimisticPending}
                error={linkAdd.error}
                onClearError={() => linkAdd.reset()}
              />
            )}
          </div>

          <div className="mt-auto space-y-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                loading={save.isPending}
                type="submit"
                size="sm"
                data-testid="todo-editor-save"
                className="max-md:min-h-11"
                disabled={save.isPending || optimisticPending || !title.trim()}
              >
                {t('save')}
              </Button>
              <Button type="button" variant="outline" size="sm" className="max-md:min-h-11" onClick={onClose}>
                {t('cancel')}
              </Button>
              {todo.status === 'open' && todo.deletedAt === null && todo.recurrence !== null && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={completeStop.isPending}
                  disabled={completeStop.isPending || dirty || optimisticPending}
                  onClick={() => !optimisticPending && completeStop.mutate()}
                  data-testid="todo-complete-stop-series"
                >
                  {t('recurrence.stopSeries')}
                </Button>
              )}
              {todo.status === 'open' && todo.deletedAt === null && <HandOverDialog todo={todo} disabled={dirty || optimisticPending} onDone={onClose} />}
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="ml-auto max-md:min-h-11"
                disabled={remove.isPending || optimisticPending}
                onClick={() => !optimisticPending && remove.mutate()}
              >
                {t('delete')}
              </Button>
            </div>
            {dirty && todo.status === 'open' && <p className="text-xs text-subtle-foreground">{t('handOverSaveFirst')}</p>}
            {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
            {completeStop.error && <ErrorText>{errorMessage(completeStop.error)}</ErrorText>}
            {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
          </div>
        </div>

        {/* Right column: metadata rail */}
        <aside
          data-testid="todo-detail-modal-meta"
          aria-label={t('detailModal.metaLabel')}
          className="w-full shrink-0 space-y-3.5 border-t border-border bg-muted/25 p-4 md:w-72 md:border-t-0 md:border-l md:pt-10"
        >
          <div className="space-y-2.5">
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

          <div className="space-y-2.5 border-t border-border/60 pt-3">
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

          <div className="space-y-2.5 border-t border-border/60 pt-3">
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
            {parsedTags.length > 0 && (
              <div className="flex flex-wrap gap-1">
                {parsedTags.map((tag) => (
                  <Badge key={tag} variant="outline" className="text-xs font-normal">
                    #{tag}
                  </Badge>
                ))}
              </div>
            )}
          </div>

          <div ref={remindSectionRef} className="space-y-2.5 border-t border-border/60 pt-3" data-testid="todo-remind">
            <span id={remindLabelId} className="block text-xs font-medium text-foreground">
              {t('fieldRemind')}
            </span>
            <div
              role="radiogroup"
              aria-labelledby={remindLabelId}
              className="grid grid-cols-3 gap-1 rounded-lg border border-border bg-muted/40 p-1"
            >
              {TODO_REMINDER_MODES.map((mode, index) => {
                const selected = effectiveRemindMode === mode;
                const disabled = mode === 'off' && remindOffDisabled;
                return (
                  <button
                    key={mode}
                    ref={(el) => {
                      remindRadioRefs.current[index] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    tabIndex={!disabled && selected ? 0 : -1}
                    data-testid={`todo-remind-mode-${mode}`}
                    onClick={() => selectRemindMode(mode)}
                    onKeyDown={(e) => onRemindRadioKeyDown(e, mode)}
                    className={cn(
                      'inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-8',
                      selected
                        ? 'bg-background text-foreground shadow-xs ring-1 ring-border'
                        : 'text-subtle-foreground hover:text-foreground',
                    )}
                  >
                    {reminderModeLabel(mode)}
                  </button>
                );
              })}
            </div>

            {effectiveRemindMode === 'off' && (
              <p className="text-xs text-subtle-foreground" data-testid="todo-remind-off-hint">
                {t('remindOffHint')}
              </p>
            )}

            {effectiveRemindMode === 'auto' && (
              <p className="text-xs text-subtle-foreground" data-testid="todo-remind-auto-hint">
                {todo.remindAt &&
                Date.parse(todo.remindAt) > reminderPresetNowMs &&
                !reminderDirty &&
                dueOn === (todo.dueOn ?? '') &&
                dueTime === (todo.dueTime ?? '')
                  ? t('remindAt', { time: formatInstantInTimeZone(todo.remindAt, activeTimeZone, locale) })
                  : dueOn === ''
                    ? t('remindAutoNoDueHint')
                    : t('remindHint')}
              </p>
            )}

            {effectiveRemindMode === 'custom' && (
              <div className="space-y-2.5" data-testid="todo-remind-custom-fields">
                <div className="grid grid-cols-1 gap-2">
                  <label className="block text-xs">
                    <span className="text-subtle-foreground">{t('remindCustomDateLabel')}</span>
                    <DateInput
                      key={`remind-date-${remindFieldKey}`}
                      value={remindCustomDate}
                      onChange={(nextDate) => {
                        setRemindCustomEdited({ date: nextDate, time: remindCustomTime, presetIso: null });
                        setRemindSubmitAttempted(false);
                      }}
                      keepInvalidOnBlur
                      onInvalidChange={setRemindDateInvalid}
                      className="mt-1"
                      inputClassName="max-md:min-h-11"
                      aria-label={t('remindCustomDateLabel')}
                      aria-invalid={remindDateHasError ? true : undefined}
                      aria-describedby={reminderErrorMessage !== null ? `${remindZoneId} ${remindErrorId}` : remindZoneId}
                      data-testid="todo-remind-custom-date"
                    />
                  </label>
                  <label className="block text-xs">
                    <span className="text-subtle-foreground">{t('remindCustomTimeLabel')}</span>
                    <TimeInput
                      key={`remind-time-${remindFieldKey}`}
                      value={remindCustomTime}
                      onChange={(nextTime) => {
                        setRemindCustomEdited({ date: remindCustomDate, time: nextTime, presetIso: null });
                        setRemindSubmitAttempted(false);
                      }}
                      keepInvalidOnBlur
                      onInvalidChange={setRemindTimeInvalid}
                      className="mt-1"
                      inputClassName="max-md:min-h-11"
                      aria-label={t('remindCustomTimeLabel')}
                      aria-invalid={remindTimeHasError ? true : undefined}
                      aria-describedby={reminderErrorMessage !== null ? `${remindZoneId} ${remindErrorId}` : remindZoneId}
                      data-testid="todo-remind-custom-time"
                    />
                  </label>
                </div>

                {reminderPresets.length > 0 && (
                  <div className="space-y-1.5" data-testid="todo-remind-presets">
                    <span className="block text-xs text-subtle-foreground">{t('remindPresetsLabel')}</span>
                    <div className="flex flex-wrap gap-1.5">
                      {reminderPresets.map(({ minutes, preset }) => {
                        const isPast = Date.parse(preset.iso) <= reminderPresetNowMs;
                        const isActive =
                          (remindPresetIso !== null && remindPresetIso === preset.iso) ||
                          (remindPresetIso === null && remindCustomDate === preset.date && remindCustomTime === preset.time);
                        const presetLabel =
                          minutes === 15
                            ? t('remindPreset15m')
                            : minutes === 30
                              ? t('remindPreset30m')
                              : t('remindPreset1h');
                        return (
                          <button
                            key={minutes}
                            type="button"
                            disabled={isPast}
                            aria-pressed={isActive}
                            data-testid={`todo-remind-preset-${minutes}`}
                            onClick={() => {
                              setRemindCustomEdited({ date: preset.date, time: preset.time, presetIso: preset.iso });
                              setRemindDateInvalid(false);
                              setRemindTimeInvalid(false);
                              setRemindInputResetKey((k) => k + 1);
                              setRemindSubmitAttempted(false);
                            }}
                            className={cn(
                              'inline-flex min-h-11 items-center rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-7',
                              isActive
                                ? 'border-primary bg-primary/10 text-foreground'
                                : 'border-border bg-background text-subtle-foreground hover:bg-muted hover:text-foreground',
                            )}
                          >
                            {presetLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <p id={remindZoneId} className="text-xs text-subtle-foreground" data-testid="todo-remind-timezone">
                  {t('remindCustomZone', { zone: activeTimeZone })}
                </p>

                {reminderErrorMessage !== null && (
                  <p
                    id={remindErrorId}
                    role="alert"
                    className="text-xs font-medium text-destructive"
                    data-testid="todo-remind-error"
                  >
                    {reminderErrorMessage}
                  </p>
                )}

                {reminderErrorMessage === null &&
                  todo.remindAt &&
                  Date.parse(todo.remindAt) > reminderPresetNowMs &&
                  !reminderDirty && (
                    <p className="text-xs text-subtle-foreground" data-testid="todo-remind-current">
                      {t('remindAt', { time: formatInstantInTimeZone(todo.remindAt, activeTimeZone, locale) })}
                    </p>
                  )}
              </div>
            )}
          </div>

          <div className="border-t border-border/60 pt-3">
            {renderRecurrenceField({ value: recurrence, onChange: setRecurrence })}
          </div>

          {writer && todo.status === 'open' && todo.deletedAt === null && onOpenTimeblock && (
            <div className="space-y-1.5 border-t border-border/60 pt-3" data-testid="todo-editor-timeblock-section">
              <span className="block text-xs text-subtle-foreground">{t('detailModal.timeblockLabel')}</span>
              {hasTimeblock && todo.dueTime && todo.durationMinutes !== null && (
                <p className="text-xs font-medium tabular-nums text-foreground">
                  {t('timeblock.badge', { time: todo.dueTime, minutes: todo.durationMinutes })}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="todo-editor-timeblock"
                className="w-full justify-start gap-1.5 max-md:min-h-11"
                disabled={optimisticPending}
                onClick={() => !optimisticPending && onOpenTimeblock(todo)}
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                {hasTimeblock ? t('detailModal.editTimeblock') : t('timeblock.button')}
              </Button>
            </div>
          )}

          {googleCalendarUrl !== null && (
            <div className="space-y-1.5 border-t border-border/60 pt-3" data-testid="todo-editor-calendar-export">
              <span className="block text-xs text-subtle-foreground">{t('exportCalendar.label')}</span>
              <a
                href={googleCalendarUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="todo-export-google-calendar"
                className={cn(
                  buttonVariants({ variant: 'outline', size: 'sm' }),
                  'w-full justify-start gap-1.5 max-md:min-h-11',
                )}
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                {t('exportCalendar.google')}
              </a>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="todo-export-ics"
                className="w-full justify-start gap-1.5 max-md:min-h-11"
                onClick={() => downloadSingleTodoIcs(exportableTodo, { openUrl })}
              >
                <ProjectIcon name="download" className="size-3.5" />
                {t('exportCalendar.downloadIcs')}
              </Button>
            </div>
          )}
        </aside>
      </form>
    </div>
  );
}

export interface TodoDetailModalProps {
  todoId: string | null;
  lists: readonly TodoListSummary[];
  writer: boolean;
  onClose: () => void;
  onOpenTimeblock: (todo: TodoSummary) => void;
  renderRecurrenceField: TodoDetailEditorProps['renderRecurrenceField'];
  renderSourceDetail: TodoDetailEditorProps['renderSourceDetail'];
}

export function TodoDetailModal({
  todoId,
  lists,
  writer,
  onClose,
  onOpenTimeblock,
  renderRecurrenceField,
  renderSourceDetail,
}: TodoDetailModalProps) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  const todo = useQuery({
    ...orpc.notes.todos.get.queryOptions({ input: { todoId: todoId ?? '' } }),
    enabled: todoId !== null && !isOptimisticTodoId(todoId),
  });
  const subscribeOptimistic = useCallback(
    (onStoreChange: () => void) => subscribeTodoOptimisticState(queryClient, onStoreChange),
    [],
  );
  const optimisticPending = useSyncExternalStore(
    subscribeOptimistic,
    () => (todoId !== null ? isTodoOptimisticDirty(queryClient, todoId) : false),
    () => false,
  );

  return (
    <Dialog
      open={todoId !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90vh] gap-0 overflow-y-auto p-0 sm:max-w-3xl"
        data-testid="todo-detail-modal"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{t('detailModal.title')}</DialogTitle>
          <DialogDescription>{t('detailModal.description')}</DialogDescription>
        </DialogHeader>
        {todoId === null ? null : todo.isPending ? (
          <div className="p-5">
            <ListSkeleton rows={3} />
          </div>
        ) : todo.error ? (
          <div className="p-5">
            <ErrorText>{errorMessage(todo.error)}</ErrorText>
          </div>
        ) : (
          <TodoDetailEditor
            key={`${todo.data.id}:${todo.data.revision}`}
            todo={todo.data}
            lists={lists}
            writer={writer}
            optimisticPending={optimisticPending}
            onClose={onClose}
            onOpenTimeblock={onOpenTimeblock}
            renderRecurrenceField={renderRecurrenceField}
            renderSourceDetail={renderSourceDetail}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
