// "Việc của tôi" (My work, issues #1673 and #1674, notes plan docs/plan/notes.md §3.10): the member's own to-dos and
// the open tasks of the positions they hold, grouped by the due day (the kernel works the group out), the to-dos in the
// member's own order. The pure parts of the screen live here: the groups, the keyboard shortcuts, where a move puts a
// to-do and the text a hand-over proposes.
import {
  DEFAULT_TIME_ZONE,
  TODO_DUE_GROUPS,
  TODO_RESCHEDULE_BATCH_MAX,
  TODO_TITLE_MAX,
  addTodoLocalDays,
  isTimeZone,
  todoAutoReminder,
  todoDueInstant,
  todoLocalTime,
  weekdayOf,
  zonedDate,
  zonedInstant,
  type AgendaEvent,
  type CalendarEventView,
  type MyWorkTask,
  type TodoDueGroup,
  type TodoListSection,
  type TodoRecurrence,
  type TodoReminder,
  type TodoStep,
  type TodoSummary,
} from '@ludy/kernel-contract';
import { FORMAT_LOCALE, type Locale } from '../i18n/locale.ts';
import { parseDateText, parseTimeText } from './date-input.ts';
import { taskTitleText } from './task-title.ts';

export interface TodoGroup {
  id: TodoDueGroup;
  items: TodoSummary[];
  // The team tasks of the group (#1674), after the to-dos, soonest first as the kernel sends them.
  tasks: MyWorkTask[];
}

export interface TodoSectionGroup {
  id: string | null;
  name: string | null;
  items: TodoSummary[];
}

export interface MyWorkProjectOption {
  id: string;
  name: string;
}

/** Distinct projects represented in My work tasks, sorted by project name. */
export function myWorkProjects(tasks: readonly MyWorkTask[]): MyWorkProjectOption[] {
  const byId = new Map<string, string>();
  for (const task of tasks) {
    if (task.project && !byId.has(task.project.id)) byId.set(task.project.id, task.project.name);
  }
  return [...byId.entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Filters My work open items by project:
 * - '' (all): keeps all personal to-dos and all team tasks.
 * - 'none': keeps only team tasks not in any project.
 * - <projectId>: keeps only team tasks belonging to that project.
 */
export function filterMyWork(
  todos: readonly TodoSummary[],
  tasks: readonly MyWorkTask[],
  projectFilter: string,
): { todos: TodoSummary[]; tasks: MyWorkTask[] } {
  if (!projectFilter) return { todos: [...todos], tasks: [...tasks] };
  if (projectFilter === 'none') {
    return { todos: [], tasks: tasks.filter((t) => t.project === null) };
  }
  return { todos: [], tasks: tasks.filter((t) => t.project?.id === projectFilter) };
}

export interface MyWorkSearchTarget {
  title: string;
  tags?: readonly string[];
  listName?: string | null;
  projectName?: string | null;
}

function normalizeMyWorkSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

/**
 * Matches a personal to-do or team task against an instant search query across title,
 * #tags, list name, and project name (case- and Vietnamese-diacritic-insensitive).
 */
export function matchesMyWorkSearchQuery(target: MyWorkSearchTarget, rawQuery: string): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return true;
  const tokens = normalizeMyWorkSearchText(trimmed).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = normalizeMyWorkSearchText(
    [
      target.title,
      ...(target.tags ?? []).map((tag) => `#${tag} ${tag}`),
      target.listName ?? '',
      target.projectName ?? '',
    ].join(' '),
  );
  return tokens.every((token) => haystack.includes(token));
}

/** Returns the upcoming Saturday (`YYYY-MM-DD`) strictly after `today` for Overdue "This weekend" reschedule. */
export function thisWeekendFrom(today: string): string {
  const wd = weekdayOf(today); // 1=Mon .. 7=Sun
  const delta = wd < 6 ? 6 - wd : 6 - wd + 7;
  return addTodoLocalDays(today, delta);
}

/** The open to-dos and tasks in the groups of My work, in group order and, within a group, in the list's own order. */
export function groupTodos(todos: readonly TodoSummary[], tasks: readonly MyWorkTask[] = []): TodoGroup[] {
  return TODO_DUE_GROUPS.map((id) => ({ id, items: todos.filter((t) => (t.group ?? 'none') === id), tasks: tasks.filter((t) => t.group === id) })).filter(
    (g) => g.items.length > 0 || g.tasks.length > 0,
  );
}

/** Groups a personal list's to-dos into its sections in section order, plus unsectioned items (or orphaned sectionIds). */
export function groupTodosBySection(todos: readonly TodoSummary[], sections: readonly TodoListSection[]): TodoSectionGroup[] {
  const validIds = new Set(sections.map((s) => s.id));
  const unsectioned = todos.filter((t) => t.sectionId === null || !validIds.has(t.sectionId));
  const out: TodoSectionGroup[] = [];
  if (unsectioned.length > 0 || sections.length === 0) {
    out.push({ id: null, name: null, items: unsectioned });
  }
  for (const s of sections) {
    out.push({ id: s.id, name: s.name, items: todos.filter((t) => t.sectionId === s.id) });
  }
  return out;
}

/**
 * The description a hand-over proposes (#1674): the to-do's details, then its steps as a list. The member reads and may
 * edit it in the confirm dialog before the team sees it. Cut to the description's limit.
 */
export function handOverDescription(todo: { details: string; checklist: readonly TodoStep[] }, max = 10_000): string {
  const steps = todo.checklist.map((s) => `- [${s.done ? 'x' : ' '}] ${s.text}`).join('\n');
  const text = [todo.details.trim(), steps].filter((part) => part !== '').join('\n\n');
  return text.slice(0, max);
}

/** The browser's time zone, which a new to-do's due day is read in; Vietnam's when the browser names none we know. */
export function browserTimeZone(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return zone && isTimeZone(zone) ? zone : DEFAULT_TIME_ZONE;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

/**
 * Where moving a to-do one place up or down its group puts it: right before the one above it, or right after the one
 * below. Null at the group's top or bottom.
 */
export function moveTarget(group: readonly TodoSummary[], id: string, direction: 'up' | 'down'): { place: 'before' | 'after'; anchorId: string } | null {
  const at = group.findIndex((t) => t.id === id);
  if (at < 0) return null;
  const neighbor = group[direction === 'up' ? at - 1 : at + 1];
  return neighbor ? { place: direction === 'up' ? 'before' : 'after', anchorId: neighbor.id } : null;
}

// The shortcuts of the screen (DESIGN.md §5.2): N a new to-do, J and K the next and previous one, X done, E edit, / search.
export type MyWorkAction = 'new' | 'next' | 'previous' | 'done' | 'edit' | 'search';
const KEYS: Readonly<Record<string, MyWorkAction>> = { n: 'new', j: 'next', k: 'previous', x: 'done', e: 'edit', '/': 'search' };

interface KeyLike {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  target: EventTarget | null;
}

// A field, a list box or anything editable takes its own keys.
function typing(target: EventTarget | null): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown; closest?: (selector: string) => unknown } | null;
  if (!el || typeof el.tagName !== 'string') return false;
  if (el.isContentEditable === true) return true;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) return true;
  return typeof el.closest === 'function' && el.closest('[role="dialog"], [contenteditable="true"]') !== null;
}

/** The action a key press asks for, or null: none for a key typed in a field, with a modifier or held down. */
export function myWorkShortcut(event: KeyLike): MyWorkAction | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.repeat || typing(event.target)) return null;
  return KEYS[event.key.toLowerCase()] ?? null;
}

/** The id one step from `current` in `order` (the first or the last when nothing is selected yet). */
export function stepSelection(order: readonly string[], current: string | null, step: 1 | -1): string | null {
  if (order.length === 0) return null;
  const at = current === null ? -1 : order.indexOf(current);
  if (at < 0) return step === 1 ? (order[0] as string) : (order[order.length - 1] as string);
  return order[Math.min(order.length - 1, Math.max(0, at + step))] as string;
}

export type UpcomingHorizon = 7 | 30;

export interface UpcomingDayBucket {
  date: string;
  todos: TodoSummary[];
  tasks: MyWorkTask[];
}

export interface UpcomingAgenda {
  overdueTodos: TodoSummary[];
  overdueTasks: MyWorkTask[];
  days: UpcomingDayBucket[];
}

/** Sequential `YYYY-MM-DD` dates from `today` covering `horizon` days (`today .. today + horizon - 1`). */
export function upcomingDates(today: string, horizon: UpcomingHorizon): string[] {
  const days: string[] = [];
  for (let offset = 0; offset < horizon; offset++) {
    days.push(addTodoLocalDays(today, offset));
  }
  return days;
}

/** Mon-Sun 7-day sequence (`YYYY-MM-DD`) containing `anchorDay` (Wave 14C Slice 2, #6950). */
export function weekDaysStartingMonday(anchorDay: string): string[] {
  const wd = weekdayOf(anchorDay); // 1=Mon .. 7=Sun
  const monday = addTodoLocalDays(anchorDay, -(wd - 1));
  const days: string[] = [];
  for (let i = 0; i < 7; i++) {
    days.push(addTodoLocalDays(monday, i));
  }
  return days;
}

/** Local `YYYY-MM-DD` day of a team task's `due` timestamp in `viewerTimeZone`, or null when undated/invalid. */
export function localDueDayOfTask(task: MyWorkTask, viewerTimeZone: string): string | null {
  if (!task.due) return null;
  const ms = Date.parse(task.due);
  if (!Number.isFinite(ms)) return null;
  const tz = isTimeZone(viewerTimeZone) ? viewerTimeZone : DEFAULT_TIME_ZONE;
  return zonedDate(tz, ms);
}

/**
 * Builds the `Sắp tới` (Upcoming) agenda (#3557): overdue personal to-dos and team tasks in the top overdue bucket,
 * followed by one bucket per local day across `horizon` days (7 or 30) starting at `today`.
 */
export function groupUpcomingAgenda(
  todos: readonly TodoSummary[],
  tasks: readonly MyWorkTask[],
  today: string,
  horizon: UpcomingHorizon,
  viewerTimeZone: string,
): UpcomingAgenda {
  const dayList = upcomingDates(today, horizon);
  const endDay = dayList[dayList.length - 1] ?? today;
  const buckets = new Map<string, UpcomingDayBucket>(dayList.map((date) => [date, { date, todos: [], tasks: [] }]));
  const overdueTodos: TodoSummary[] = [];
  const overdueTasks: MyWorkTask[] = [];

  for (const todo of todos) {
    if (todo.group === 'overdue') {
      overdueTodos.push(todo);
      continue;
    }
    const targetDay = todo.dueOn !== null && todo.dueOn < today && todo.group === 'today' ? today : todo.dueOn;
    if (targetDay !== null && targetDay >= today && targetDay <= endDay) {
      buckets.get(targetDay)?.todos.push(todo);
    }
  }

  for (const task of tasks) {
    const day = localDueDayOfTask(task, viewerTimeZone);
    if (task.group === 'overdue') {
      overdueTasks.push(task);
      continue;
    }
    const targetDay = day !== null && day < today && task.group === 'today' ? today : day;
    if (targetDay !== null && targetDay >= today && targetDay <= endDay) {
      buckets.get(targetDay)?.tasks.push(task);
    }
  }

  return {
    overdueTodos,
    overdueTasks,
    days: dayList.map((date) => buckets.get(date)!),
  };
}

function utcMiddayOfDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1, 12, 0, 0));
}

/** Short weekday label for a `YYYY-MM-DD` date without shifting across local time zones. */
export function formatDayBucketWeekday(day: string, locale: Locale): string {
  return new Intl.DateTimeFormat(FORMAT_LOCALE[locale], { weekday: 'short', timeZone: 'UTC' }).format(utcMiddayOfDay(day));
}

/** Short `DD/MM` date label matching `formatDate`'s day-first order (`dd/mm`) without shifting across time zones. */
export function formatDayBucketShort(day: string, _locale: Locale): string {
  const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return day;
  return `${m[2]}/${m[1]}`;
}

/** Month and year label for the 7-day week strip containing `anchorDay` (e.g. `Tháng 12 2026` / `December 2026`). */
export function formatWeekStripMonth(anchorDay: string, locale: Locale): string {
  const days = weekDaysStartingMonday(anchorDay);
  const midDay = days[3] ?? anchorDay;
  if (locale === 'vi') {
    const m = /^(\d{4})-(\d{2})-\d{2}$/.exec(midDay);
    if (m) return `Tháng ${Number(m[2])} ${m[1]}`;
  }
  return new Intl.DateTimeFormat(FORMAT_LOCALE[locale], {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(utcMiddayOfDay(midDay));
}

/** Splits `ids` into batches capped at `max` (`TODO_RESCHEDULE_BATCH_MAX`) for bulk reschedule calls. */
export function chunkTodoIds(ids: readonly string[], max = TODO_RESCHEDULE_BATCH_MAX): string[][] {
  const out: string[][] = [];
  const step = Math.max(1, max);
  for (let i = 0; i < ids.length; i += step) {
    out.push(ids.slice(i, i + step));
  }
  return out;
}

export type TodoRecurrencePreset = 'none' | 'daily' | 'weekly' | 'monthly' | 'monthEnd' | 'custom';

/** Maps a stored recurrence rule to the UI selector preset. */
export function todoRecurrencePreset(recurrence: TodoRecurrence | null | undefined): TodoRecurrencePreset {
  if (!recurrence) return 'none';
  if (recurrence.interval === 1) {
    if (recurrence.freq === 'daily') return 'daily';
    if (recurrence.freq === 'weekly' && recurrence.byWeekday === undefined) return 'weekly';
    if (recurrence.freq === 'monthly' && recurrence.byMonthDay === -1) return 'monthEnd';
    if (recurrence.freq === 'monthly' && recurrence.byMonthDay === undefined) return 'monthly';
  }
  return 'custom';
}

/** Canonical equality for two recurrence rules, ignoring unspecified optional keys. */
export function todoRecurrenceEqual(a: TodoRecurrence | null | undefined, b: TodoRecurrence | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.freq === b.freq
    && a.interval === b.interval
    && (a.byWeekday ?? null) === (b.byWeekday ?? null)
    && (a.byMonthDay ?? null) === (b.byMonthDay ?? null)
  );
}

export type MyWorkCalendarMode = 'day' | 'week';

export interface MyWorkCalendarRange {
  days: string[];
  from: string;
  to: string;
}

/** Parse "HH:mm" into minutes since midnight, or null when malformed. */
export function parseHmMinutes(hhmm: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min >= 60 || (h === 24 && min > 0)) return null;
  return h * 60 + min;
}

/** Format minutes since midnight (0..1440) as "HH:mm". */
export function formatMinutesHm(minutes: number): string {
  const clamped = Math.max(0, Math.min(24 * 60, Math.round(minutes)));
  const h = String(Math.floor(clamped / 60)).padStart(2, '0');
  const m = String(clamped % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/** Adds `minutes` to an "HH:mm" wall-clock time, clamped to "24:00" on the same day. */
export function addMinutesToTime(hhmm: string, minutes: number): string {
  const base = parseHmMinutes(hhmm);
  if (base === null) return hhmm;
  return formatMinutesHm(base + minutes);
}

/** Local "HH:mm" wall-clock time for an ISO instant in `timeZone`. */
export function localTimeHm(iso: string, timeZone: string): string {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '00:00';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${h === '24' ? '00' : h}:${m}`;
}

/** Returns local `YYYY-MM-DD` days and UTC `[from, to)` instant bounds for a day or Mon-Sun week view. */
export function calendarDayRange(anchorDay: string, mode: MyWorkCalendarMode, timeZone: string): MyWorkCalendarRange {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const days: string[] = [];
  if (mode === 'day') {
    days.push(anchorDay);
  } else {
    const weekday = weekdayOf(anchorDay); // 1=Mon .. 7=Sun
    const monday = addTodoLocalDays(anchorDay, -(weekday - 1));
    for (let i = 0; i < 7; i++) {
      days.push(addTodoLocalDays(monday, i));
    }
  }
  const firstDay = days[0] ?? anchorDay;
  const lastDay = days[days.length - 1] ?? anchorDay;
  const from = new Date(zonedInstant(zone, firstDay, 0)).toISOString();
  const to = new Date(zonedInstant(zone, addTodoLocalDays(lastDay, 1), 0)).toISOString();
  return { days, from, to };
}

export interface MyWorkCalendarItem {
  id: string;
  source: 'todo' | 'team_task' | 'meeting' | 'calendar';
  kind: CalendarEventView['kind'] | 'meeting' | 'team_task';
  day: string;
  startTime: string;
  endTime: string;
  startMin: number;
  endMin: number;
  durationMinutes: number;
  title: string | null;
  todo?: TodoSummary;
  task?: MyWorkTask;
  meeting?: AgendaEvent;
  event?: CalendarEventView;
}

const TEAM_TASK_CALENDAR_DURATION_MINUTES = 30;

/**
 * Prefilled values for creating a personal timeblocked focus block from a team/project task
 * shown on My Work Calendar (#7085). Keeps ludy_kernel.task and ludy_notes.todo boundaries clean.
 */
export function focusBlockDefaultsForTask(
  item: Pick<MyWorkCalendarItem, 'day' | 'startTime' | 'title' | 'task'>,
): { title: string; dueOn: string; dueTime: string; durationMinutes: number } {
  const rawTitle = (item.task ? taskTitleText(item.task) : (item.title ?? '')).trim();
  const title = rawTitle.slice(0, TODO_TITLE_MAX);
  const startMin = parseHmMinutes(item.startTime);
  const dueTime =
    startMin !== null && startMin > 0 && startMin < 23 * 60 + 45
      ? item.startTime
      : '09:00';
  return {
    title,
    dueOn: item.day,
    dueTime,
    durationMinutes: TEAM_TASK_CALENDAR_DURATION_MINUTES,
  };
}

/**
 * Merges the member's timeblocked to-dos, assigned team/project tasks with a due date,
 * non-todo calendar events, and Meetings agenda events into per-day sorted items,
 * preserving ADR-0037 privacy (`title: null` renders opaque busy).
 */
export function mergeMyWorkCalendarItems(input: {
  days: readonly string[];
  timeZone: string;
  todos: readonly TodoSummary[];
  tasks?: readonly MyWorkTask[];
  events: readonly CalendarEventView[];
  agendaEvents: readonly AgendaEvent[];
}): Record<string, MyWorkCalendarItem[]> {
  const zone = isTimeZone(input.timeZone) ? input.timeZone : DEFAULT_TIME_ZONE;
  const byDay: Record<string, MyWorkCalendarItem[]> = {};
  for (const d of input.days) byDay[d] = [];

  const linkedEventIds = new Set<string>();
  const meetingSpans = new Set<string>();

  for (const todo of input.todos) {
    if (todo.status !== 'open' || todo.deletedAt !== null) continue;
    if (!todo.dueOn || !todo.dueTime || todo.durationMinutes === null || todo.calendarEventId === null) continue;
    linkedEventIds.add(todo.calendarEventId);
    const bucket = byDay[todo.dueOn];
    if (!bucket) continue;
    const startMin = parseHmMinutes(todo.dueTime);
    if (startMin === null) continue;
    const endMin = Math.min(24 * 60, startMin + todo.durationMinutes);
    bucket.push({
      id: `todo:${todo.id}`,
      source: 'todo',
      kind: 'todo',
      day: todo.dueOn,
      startTime: todo.dueTime,
      endTime: formatMinutesHm(endMin),
      startMin,
      endMin,
      durationMinutes: todo.durationMinutes,
      title: todo.title,
      todo,
    });
  }

  for (const task of input.tasks ?? []) {
    if (!task.due) continue;
    const dueMs = Date.parse(task.due);
    if (!Number.isFinite(dueMs)) continue;
    const day = zonedDate(zone, dueMs);
    const bucket = byDay[day];
    if (!bucket) continue;
    const startTime = localTimeHm(task.due, zone);
    const startMin = parseHmMinutes(startTime) ?? 9 * 60;
    const endMin = Math.min(24 * 60, startMin + TEAM_TASK_CALENDAR_DURATION_MINUTES);
    bucket.push({
      id: `task:${task.id}`,
      source: 'team_task',
      kind: 'team_task',
      day,
      startTime,
      endTime: formatMinutesHm(endMin),
      startMin,
      endMin,
      durationMinutes: TEAM_TASK_CALENDAR_DURATION_MINUTES,
      title: taskTitleText(task),
      task,
    });
  }

  for (const meeting of input.agendaEvents) {
    const startMs = Date.parse(meeting.startsAt);
    const endMs = Date.parse(meeting.endsAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    const day = zonedDate(zone, startMs);
    meetingSpans.add(`${day}|${startMs}|${endMs}`);
    const bucket = byDay[day];
    if (!bucket) continue;
    const startTime = localTimeHm(meeting.startsAt, zone);
    const startMin = parseHmMinutes(startTime) ?? 0;
    const rawMins = Math.max(15, Math.round((endMs - startMs) / 60_000));
    const endMin = Math.min(24 * 60, startMin + rawMins);
    bucket.push({
      id: `meeting:${meeting.id}`,
      source: 'meeting',
      kind: 'meeting',
      day,
      startTime,
      endTime: formatMinutesHm(endMin),
      startMin,
      endMin,
      durationMinutes: rawMins,
      title: meeting.title,
      meeting,
    });
  }

  for (const event of input.events) {
    if (event.kind === 'todo' && linkedEventIds.has(event.id)) continue;
    const startMs = Date.parse(event.startsAt);
    const endMs = Date.parse(event.endsAt);
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) continue;
    const day = zonedDate(zone, startMs);
    // Avoid duplicating an opaque external calendar block that matches a loaded Meetings agenda entry.
    if ((event.kind === 'google' || event.kind === 'microsoft') && event.title === null && meetingSpans.has(`${day}|${startMs}|${endMs}`)) {
      continue;
    }
    const bucket = byDay[day];
    if (!bucket) continue;
    const startTime = localTimeHm(event.startsAt, zone);
    const startMin = parseHmMinutes(startTime) ?? 0;
    const rawMins = Math.max(15, Math.round((endMs - startMs) / 60_000));
    const endMin = Math.min(24 * 60, startMin + rawMins);
    bucket.push({
      id: `cal:${event.id}`,
      source: 'calendar',
      kind: event.kind,
      day,
      startTime,
      endTime: formatMinutesHm(endMin),
      startMin,
      endMin,
      durationMinutes: rawMins,
      title: event.title,
      event,
    });
  }

  for (const d of input.days) {
    byDay[d]?.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin || a.id.localeCompare(b.id));
  }
  return byDay;
}

export const TODO_REMINDER_MODES = ['off', 'auto', 'custom'] as const;
export type TodoReminderMode = (typeof TODO_REMINDER_MODES)[number];
export const TODO_REMINDER_PRESET_MINUTES = [15, 30, 60] as const;

export interface TodoReminderDraft {
  mode: TodoReminderMode;
  customDate: string;
  customTime: string;
  // Preserves the exact UTC instant when selected via a preset so DST fall-back repeated wall times stay exact.
  presetIso?: string | null;
}

/** Projects a valid ISO instant into local YYYY-MM-DD and HH:mm strings in `timeZone`. */
export function projectInstantToLocal(iso: string | null | undefined, timeZone: string): { date: string; time: string } {
  if (!iso) return { date: '', time: '' };
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return { date: '', time: '' };
  const tz = isTimeZone(timeZone) ? timeZone : browserTimeZone();
  return {
    date: zonedDate(tz, ms),
    time: todoLocalTime(new Date(ms), tz),
  };
}

/** Formats an ISO instant in `timeZone` using the active UI locale, matching the modal's time zone label. */
export function formatInstantInTimeZone(iso: string, timeZone: string, locale: Locale): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const tz = isTimeZone(timeZone) ? timeZone : browserTimeZone();
  return new Intl.DateTimeFormat(FORMAT_LOCALE[locale], {
    timeZone: tz,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

/**
 * Effective IANA time zone for editing a to-do's due time and custom reminder:
 * follows browserTimeZone() when dueOn changes, otherwise keeps todo.timeZone (when valid).
 */
export function effectiveTodoTimeZone(
  todoTimeZone: string,
  dueOn: string,
  originalDueOn: string | null,
): string {
  const candidate = dueOn && dueOn !== (originalDueOn ?? '') ? browserTimeZone() : todoTimeZone;
  return isTimeZone(candidate) ? candidate : browserTimeZone();
}

/**
 * Derives the initial reminder editor state from a loaded Todo, matching the backend's `wasAuto`
 * heuristic in modules/notes/src/todos.ts without needing an extra column.
 */
export function initialTodoReminderState(
  todo: Pick<TodoSummary, 'dueOn' | 'dueAt' | 'timeZone' | 'remindAt'>,
): TodoReminderDraft {
  if (todo.remindAt === null) {
    return { mode: todo.dueOn === null ? 'auto' : 'off', customDate: '', customTime: '' };
  }
  const ms = Date.parse(todo.remindAt);
  if (!Number.isFinite(ms)) {
    return { mode: todo.dueOn === null ? 'auto' : 'off', customDate: '', customTime: '' };
  }
  const dueAtDate = todo.dueAt !== null && Number.isFinite(Date.parse(todo.dueAt)) ? new Date(todo.dueAt) : null;
  const autoAt = todoAutoReminder({ dueOn: todo.dueOn, dueAt: dueAtDate, timeZone: todo.timeZone });
  if (autoAt !== null && ms === autoAt.getTime()) {
    return { mode: 'auto', customDate: '', customTime: '' };
  }
  const projected = projectInstantToLocal(todo.remindAt, todo.timeZone);
  return {
    mode: 'custom',
    customDate: projected.date,
    customTime: projected.time,
  };
}

/**
 * Computes a custom reminder local date/time `minutesBefore` a valid due date+time in `timeZone`.
 * Returns null when dueOn/dueTime are absent or malformed.
 */
export function computeReminderPreset(
  dueOn: string,
  dueTime: string,
  timeZone: string,
  minutesBefore: number,
): { date: string; time: string; iso: string } | null {
  const validDate = parseDateText(dueOn, 'day');
  const validTime = parseTimeText(dueTime);
  if (!validDate || !validTime || !Number.isFinite(minutesBefore) || minutesBefore < 0) return null;
  const tz = isTimeZone(timeZone) ? timeZone : browserTimeZone();
  const dueMs = todoDueInstant(validDate, validTime, tz).getTime();
  const targetMs = dueMs - minutesBefore * 60_000;
  if (!Number.isFinite(targetMs)) return null;
  return {
    date: zonedDate(tz, targetMs),
    time: todoLocalTime(new Date(targetMs), tz),
    iso: new Date(targetMs).toISOString(),
  };
}

export type TodoReminderResolution =
  | { ok: true; reminder: TodoReminder | undefined; iso: string | null }
  | { ok: false; error: 'missing' | 'invalid' | 'past' };

/**
 * Validates and converts the reminder draft into the `zTodoUpdate.reminder` payload.
 * When `touched` is false, omits `reminder` so the backend preserves existing reminders.
 */
export function resolveTodoReminder(
  draft: TodoReminderDraft,
  timeZone: string,
  touched: boolean,
  now: Date = new Date(),
  rawInvalid = false,
): TodoReminderResolution {
  if (!touched) return { ok: true, reminder: undefined, iso: null };
  if (draft.mode === 'off') return { ok: true, reminder: 'off', iso: null };
  if (draft.mode === 'auto') return { ok: true, reminder: 'auto', iso: null };
  if (rawInvalid) return { ok: false, error: 'invalid' };
  const dateTrimmed = draft.customDate.trim();
  const timeTrimmed = draft.customTime.trim();
  if (!dateTrimmed || !timeTrimmed) return { ok: false, error: 'missing' };
  if (draft.presetIso) {
    const presetMs = Date.parse(draft.presetIso);
    if (!Number.isFinite(presetMs)) return { ok: false, error: 'invalid' };
    if (presetMs <= now.getTime()) return { ok: false, error: 'past' };
    const iso = new Date(presetMs).toISOString();
    return { ok: true, reminder: { at: iso }, iso };
  }
  const validDate = parseDateText(dateTrimmed, 'day');
  const validTime = parseTimeText(timeTrimmed);
  if (!validDate || !validTime) return { ok: false, error: 'invalid' };
  const tz = isTimeZone(timeZone) ? timeZone : browserTimeZone();
  const instant = todoDueInstant(validDate, validTime, tz);
  const ms = instant.getTime();
  if (!Number.isFinite(ms)) return { ok: false, error: 'invalid' };
  if (ms <= now.getTime()) return { ok: false, error: 'past' };
  const iso = instant.toISOString();
  return { ok: true, reminder: { at: iso }, iso };
}
