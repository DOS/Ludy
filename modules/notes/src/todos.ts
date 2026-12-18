// A member's own to-dos (issue #1673, plan docs/plan/notes.md §3.2, §3.5, §3.8 and step N4, ADR-0037). A to-do is
// always private: the database's row policies show it to its owner alone, so every query here reads only the caller's
// own, and another member's to-do answers TODO_NOT_FOUND as if it did not exist, for an owner or admin of the org too.
// Agents run none of these (no command declares `agent`), and the system context reads none (its definers count).
//
// Audit rows are anchored in the WORM stream and outlive an erasure, so a command's audit facts carry ids, the due day
// and changed field names, and a marker for the text (auditValue), never the title, details or steps. Command results
// carry ids and the revision only, since idempotency rows keep them.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  OPEN_ACTIONS_PAGE_MAX,
  PROJECT_TASK_MAP_LIMIT,
  REBALANCE_AT,
  TODO_LISTS_MAX,
  TODO_LIST_COLORS,
  auditValue,
  countTaskChecklistSteps,
  formatQuickCaptureDetails,
  isSpringForwardDate,
  keyBetween,
  nextTodoOccurrenceDate,
  normalizeTodoRecurrence,
  parseTodoRecurrence,
  recoverSpringForwardDueTime,
  shiftTodoSchedule,
  spreadKeys,
  taskStanding,
  todoAutoReminder,
  todoDueInstant,
  todoLocalTime,
  todoStanding,
  zId,
  zMyWorkInput,
  zNoteMeetingHandoffActionItemTodo,
  zNoteMeetingHandoffState,
  zNoteMeetingHandoffStateInput,
  zTodoComplete,
  zTodoCreate,
  zTodoFromMeetingActionItemCommand,
  zTodoQuickCapture,
  zTodoHandOver,
  zTodoLinkAdd,
  zTodoLinkRemove,
  zTodoList,
  zTodoListCreate,
  zTodoListRef,
  zTodoListUpdate,
  zTodoRef,
  zTodoReopen,
  zTodoReorder,
  zTodoReschedule,
  zTodoTimeblock,
  zTodoTimeblockBatch,
  zTodoUntimeblock,
  zTodoUpdate,
  zonedDate,
  type MeetingDetail,
  type MyWork,
  type MyWorkTask,
  type NoteMeetingHandoffActionItemTodo,
  type NoteMeetingHandoffState,
  type ProjectTaskProjectEntry,
  type TaskChecklistStep,
  type Todo,
  type TodoCompleteResult,
  type TodoCount,
  type TodoFromMeetingActionItemsResult,
  type TodoHandedOver,
  type TodoListColor,
  type TodoListSection,
  type TodoListSectionInput,
  type TodoListSummary,
  type TodoListWritten,
  type TodoListsResponse,
  type TodoPriority,
  type TodoRecurrence,
  type TodoReminder,
  type TodoRescheduled,
  type TodoSourceNote,
  type TodoStatus,
  type TodoStep,
  type TodoStoppedSibling,
  type TodoSummary,
  type TodoTimeblockBatchAppliedItem,
  type TodoTimeblockBatchCreatedFocusTodo,
  type TodoTimeblockBatchResult,
  type TodoTimeblockBatchSkippedItem,
  type TodoTimeblocked,
  type TodoUntimeblocked,
  type TodoWritten,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { insertRecordLink, loadEnrichedLinks } from './links.ts';
import { lockNote, lockNotesEraseShared } from './locks.ts';
import { notesManifest } from './manifest.ts';

// Owners, admins and members keep to-dos; viewers write none (notes.md §3.5). They run the reads, where the row
// policies show them none but their own: a member made a viewer still reads what they wrote.
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const TODO = notesManifest.tables.ludy_notes.todo;
const TODO_LIST = notesManifest.tables.ludy_notes.todo_list;

export const TODO_SUMMARY_COLUMNS = [
  'id',
  'title',
  'checklist',
  'status',
  'priority',
  'tags',
  'list_id',
  'section_id',
  'due_on',
  'due_at',
  'deadline_date',
  'time_zone',
  'duration_minutes',
  'calendar_event_id',
  'remind_at',
  'sort_key',
  'source_note_id',
  'source_meeting_id',
  'source_action_item_id',
  'task_id',
  'recurrence',
  'series_id',
  'tainted',
  'revision',
  'created_at',
  'updated_at',
  'done_at',
  'deleted_at',
] as const;
const SUMMARY = TODO_SUMMARY_COLUMNS;

interface SummaryRow {
  id: string;
  title: string;
  checklist: unknown;
  status: TodoStatus;
  priority: number;
  tags: string[];
  list_id: string | null;
  section_id: string | null;
  due_on: string | null;
  due_at: Date | string | null;
  deadline_date: string | null;
  time_zone: string;
  duration_minutes: number | null;
  calendar_event_id: string | null;
  remind_at: Date | string | null;
  sort_key: string;
  source_note_id: string | null;
  source_meeting_id: string | null;
  source_action_item_id: string | null;
  task_id: string | null;
  recurrence: unknown;
  series_id: string | null;
  tainted: boolean;
  revision: number;
  created_at: Date | string;
  updated_at: Date | string;
  done_at: Date | string | null;
  deleted_at: Date | string | null;
}

const iso = (d: Date | string | null): string | null => (d === null ? null : new Date(d).toISOString());
const steps = (checklist: unknown): TodoStep[] => (Array.isArray(checklist) ? (checklist as TodoStep[]) : []);

// Batch-reads distinct source notes under the caller's own RLS (non-trashed only): returns { id, title, available: true }
// when readable, and { id, title: null, available: false } when unreadable or trashed (never leaking its title).
export async function loadSourceNotes(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rows: ReadonlyArray<Pick<SummaryRow, 'source_note_id'>>,
): Promise<Map<string, TodoSourceNote>> {
  const ids = [...new Set(rows.map((r) => r.source_note_id).filter((id): id is string => id !== null))];
  const map = new Map<string, TodoSourceNote>();
  if (ids.length === 0) return map;
  const readable = await ctx.trx
    .selectFrom('ludy_notes.note')
    .select(['id', 'title'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .execute();
  for (const note of readable) {
    map.set(note.id, { id: note.id, title: note.title, available: true });
  }
  for (const id of ids) {
    if (!map.has(id)) map.set(id, { id, title: null, available: false });
  }
  return map;
}

export function todoSummaryRow(r: SummaryRow, now: Date, sourceNotes?: ReadonlyMap<string, TodoSourceNote>): TodoSummary {
  const dueAt = r.due_at === null ? null : new Date(r.due_at);
  const list = steps(r.checklist);
  const standing = r.status === 'open' && r.deleted_at === null ? todoStanding({ dueOn: r.due_on, dueAt, timeZone: r.time_zone }, now) : null;
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    priority: (r.priority ?? 4) as TodoPriority,
    tags: Array.isArray(r.tags) ? r.tags : [],
    listId: r.list_id ?? null,
    sectionId: r.section_id ?? null,
    dueOn: r.due_on,
    dueAt: dueAt?.toISOString() ?? null,
    dueTime: dueAt ? todoLocalTime(dueAt, r.time_zone) : null,
    deadlineDate: r.deadline_date ?? null,
    durationMinutes: r.duration_minutes ?? null,
    calendarEventId: r.calendar_event_id ?? null,
    timeZone: r.time_zone,
    remindAt: iso(r.remind_at),
    group: standing?.group ?? null,
    overdue: standing?.overdue ?? false,
    steps: { done: list.filter((s) => s.done).length, total: list.length },
    sourceNoteId: r.source_note_id,
    sourceNote: r.source_note_id === null ? null : (sourceNotes?.get(r.source_note_id) ?? { id: r.source_note_id, title: null, available: false }),
    sourceMeetingId: r.source_meeting_id ?? null,
    sourceActionItemId: r.source_action_item_id ?? null,
    taskId: r.task_id,
    recurrence: parseTodoRecurrence(r.recurrence),
    seriesId: r.series_id,
    tainted: r.tainted,
    revision: r.revision,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    doneAt: iso(r.done_at),
    deletedAt: iso(r.deleted_at),
  };
}
const summary = todoSummaryRow;

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

const notFound = () => new DomainError('TODO_NOT_FOUND', 404, 'Không tìm thấy việc này');
const revisionConflict = (revision: number) =>
  new DomainError('TODO_REVISION_CONFLICT', 409, 'Việc này vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', { revision });
const listNotFound = () => new DomainError('TODO_LIST_NOT_FOUND', 404, 'Không tìm thấy danh sách này');
const listRevisionConflict = (revision: number) =>
  new DomainError('TODO_LIST_REVISION_CONFLICT', 409, 'Danh sách này vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', { revision });
const sectionNotFound = () => new DomainError('TODO_SECTION_NOT_FOUND', 400, 'Không tìm thấy mục này trong danh sách');
const listLimitReached = () => new DomainError('TODO_LIST_LIMIT_REACHED', 422, 'Bạn đã tạo tối đa số danh sách cá nhân');

const listTarget = (input: { listId: string }) => ({ type: 'notes.todo_list', id: input.listId });
const listWritten = (row: { id: string; revision: number }): TodoListWritten => ({ listId: row.id, revision: row.revision });
export const listColorOf = (raw: string | null): TodoListColor | null =>
  raw !== null && (TODO_LIST_COLORS as readonly string[]).includes(raw) ? (raw as TodoListColor) : null;

export function parseSections(raw: unknown): TodoListSection[] {
  if (!Array.isArray(raw)) return [];
  const out: TodoListSection[] = [];
  for (const item of raw) {
    if (typeof item === 'object' && item !== null && 'id' in item && 'name' in item && typeof item.id === 'string' && typeof item.name === 'string') {
      out.push({ id: item.id, name: item.name });
    }
  }
  return out;
}

function normalizeSections(inputs: ReadonlyArray<TodoListSectionInput>): TodoListSection[] {
  const seen = new Set<string>();
  return inputs.map((item) => {
    let id = item.id ?? `sec_${randomUUID().slice(0, 8)}`;
    while (seen.has(id)) id = `sec_${randomUUID().slice(0, 8)}`;
    seen.add(id);
    return { id, name: item.name };
  });
}

const normalizeListId = (listId: string | null): string | null => (listId === null ? null : listId.toLowerCase());

// Verify personal list readability/liveness under caller RLS and section_id membership (no existence oracle).
// Takes FOR SHARE when called during a write so concurrent todo_list.update/delete cannot race past it.
async function validateTodoListAndSection(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  listId: string | null,
  sectionId: string | null,
  lockShare = false,
): Promise<void> {
  if (listId === null) {
    if (sectionId !== null) throw sectionNotFound();
    return;
  }
  let q = ctx.trx
    .selectFrom('ludy_notes.todo_list')
    .select(['id', 'sections'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', listId)
    .where('deleted_at', 'is', null);
  if (lockShare) q = q.forShare();
  const list = await q.executeTakeFirst();
  if (!list) throw listNotFound();
  if (sectionId !== null && !parseSections(list.sections).some((s) => s.id === sectionId)) {
    throw sectionNotFound();
  }
}

// The caller's to-do (row policies: their own only), with its details, locked for a change when `lock` is set.
async function load(ctx: Pick<QueryContext, 'trx' | 'orgId'>, todoId: string, lock: boolean): Promise<SummaryRow & { details: string | null }> {
  let q = ctx.trx.selectFrom('ludy_notes.todo').select([...SUMMARY, 'details']).where('org_id', '=', ctx.orgId).where('id', '=', todoId);
  if (lock) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw notFound();
  return row;
}

// Reads the immutable series lock key (`series_id ?? id`) without locking rows so series-level advisory locks can be
// acquired before any FOR UPDATE row locks.
async function seriesLockKey(ctx: Pick<QueryContext, 'trx' | 'orgId'>, todoId: string): Promise<string> {
  const meta = await ctx.trx
    .selectFrom('ludy_notes.todo')
    .select(['id', 'series_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', todoId)
    .executeTakeFirst();
  if (!meta) throw notFound();
  return meta.series_id ?? meta.id;
}

// Serializes series-wide transitions (spawn, stopSeries, and reopen/undo) on an org-scoped advisory xact lock.
async function lockTodoSeries(ctx: Pick<QueryContext, 'trx' | 'orgId'>, seriesKey: string): Promise<void> {
  const lockKey = `ludy_notes.todo_series:${ctx.orgId.toLowerCase()}:${seriesKey.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

// Serializes per-(org, user) personal to-do sort_key reads and REBALANCE_AT key spreading so
// concurrent creates, imports, reorders, and recurring spawns never compute colliding keys.
export async function lockTodoSortOrder(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string): Promise<void> {
  const lockKey = `ludy_notes.todo_sort_order:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

// Serializes per-(org, user) personal to-do list creation and sort_key rebalancing.
export async function lockTodoListOrder(ctx: Pick<CommandContext, 'trx' | 'orgId'>, userId: string): Promise<void> {
  const lockKey = `ludy_notes.todo_list_order:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

// Lock rows in canonical id ASC order before spreading sort keys so multi-row rebalances never deadlock.
export async function lockTodosInOrder(ctx: Pick<CommandContext, 'trx' | 'orgId'>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await sql`WITH locked AS MATERIALIZED (
    SELECT id FROM ludy_notes.todo WHERE org_id = ${ctx.orgId}::uuid AND id = ANY(${[...ids]}::uuid[]) ORDER BY id FOR UPDATE
  )
  SELECT pg_catalog.count(*)::int AS n FROM locked`.execute(ctx.trx);
}

// Lock personal to-do lists in canonical id ASC order before multi-row sort_key updates.
export async function lockTodoListsInOrder(ctx: Pick<CommandContext, 'trx' | 'orgId'>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await sql`WITH locked AS MATERIALIZED (
    SELECT id FROM ludy_notes.todo_list WHERE org_id = ${ctx.orgId}::uuid AND id = ANY(${[...ids]}::uuid[]) ORDER BY id FOR UPDATE
  )
  SELECT pg_catalog.count(*)::int AS n FROM locked`.execute(ctx.trx);
}

function assertNotInTrash(row: Pick<SummaryRow, 'deleted_at'>): void {
  if (row.deleted_at !== null) throw new DomainError('TODO_IN_TRASH', 409, 'Việc này đang ở thùng rác; hãy khôi phục trước');
}

// The due day and time as stored: the time becomes an instant on that day in the to-do's time zone.
export function due(input: { dueOn: string | null; dueTime: string | null; timeZone: string }): { due_on: string | null; due_at: Date | null; time_zone: string } {
  return {
    due_on: input.dueOn,
    due_at: input.dueOn !== null && input.dueTime !== null ? todoDueInstant(input.dueOn, input.dueTime, input.timeZone) : null,
    time_zone: input.timeZone,
  };
}

// When the reminder is due (notes.md §3.8), and whether it counts as passed: an automatic time already past (a to-do
// written for today after 8:00) is kept, so it still reads as automatic and follows a moved due day, but marked passed,
// so it is not sent at once; a picked time must be ahead.
export function remindAt(reminder: TodoReminder, at: { due_on: string | null; due_at: Date | null; time_zone: string }, now: Date): { at: Date | null; passed: boolean } {
  if (reminder === 'off') return { at: null, passed: false };
  if (reminder === 'auto') {
    const auto = todoAutoReminder({ dueOn: at.due_on, dueAt: at.due_at, timeZone: at.time_zone });
    return { at: auto, passed: auto !== null && auto.getTime() <= now.getTime() };
  }
  const picked = new Date(reminder.at);
  if (picked.getTime() <= now.getTime()) throw new DomainError('TODO_REMINDER_PAST', 400, 'Giờ nhắc đã qua; hãy chọn một giờ sắp tới');
  return { at: picked, passed: false };
}

// A reminder time already passed when scheduled or shifted is stamped passed so the background worker skips late pushes.
const passedAt = (at: Date | null, now: Date): Date | null => (at !== null && at.getTime() <= now.getTime() ? now : null);

// A to-do back in the list (reopened, restored) whose reminder time passed meanwhile is not reminded late.
const reminderPassed = (now: Date) => sql<Date | null>`CASE WHEN remind_at <= ${now}::timestamptz AND reminded_at IS NULL THEN ${now}::timestamptz ELSE reminded_at END`;

interface SeriesTimeRow {
  id: string;
  due_on: string | null;
  due_at: Date | string | null;
  time_zone: string;
  created_at: Date | string;
  created_at_us?: string;
}

const SPRING_FORWARD_SIBLING_LIMIT = 64;
const CREATED_AT_US_SQL = sql<string>`pg_catalog.to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function compareRowOrderDesc(
  a: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
  b: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
): number {
  if (a.created_at_us !== undefined && b.created_at_us !== undefined) {
    if (a.created_at_us !== b.created_at_us) return a.created_at_us > b.created_at_us ? -1 : 1;
  } else {
    const diff = new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    if (diff !== 0) return diff;
  }
  return b.id < a.id ? -1 : b.id > a.id ? 1 : 0;
}

function isPriorRow(
  r: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
  cursor: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
): boolean {
  return compareRowOrderDesc(r, cursor) > 0;
}

function isDecisiveSpringForwardPrior(
  actualLocal: string,
  timeZone: string,
  candidate: SeriesTimeRow,
): boolean {
  if (candidate.due_on === null || candidate.due_at === null || candidate.time_zone !== timeZone) {
    return false;
  }
  return todoLocalTime(new Date(candidate.due_at), timeZone) !== actualLocal || !isSpringForwardDate(candidate.due_on, timeZone);
}

function findFirstDecisiveDescending(
  sortedDescRows: ReadonlyArray<SeriesTimeRow>,
  actualLocal: string,
  timeZone: string,
  priorTo?: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
): SeriesTimeRow | null {
  for (const row of sortedDescRows) {
    if (priorTo && !isPriorRow(row, priorTo)) continue;
    if (isDecisiveSpringForwardPrior(actualLocal, timeZone, row)) return row;
  }
  return null;
}

function toSeriesOccurrence(row: SeriesTimeRow): { dueOn: string | null; dueAt: Date | null; timeZone: string } {
  return { dueOn: row.due_on, dueAt: row.due_at === null ? null : new Date(row.due_at), timeZone: row.time_zone };
}

async function resolveCreatedAtUs(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  row: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>,
): Promise<string> {
  if (row.created_at_us !== undefined) return row.created_at_us;
  const found = await ctx.trx
    .selectFrom('ludy_notes.todo')
    .select(CREATED_AT_US_SQL.as('created_at_us'))
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', row.id)
    .executeTakeFirst();
  return found?.created_at_us ?? new Date(row.created_at).toISOString();
}

async function fetchSpringForwardSiblings(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  userId: string,
  current: {
    id: string;
    due_on: string;
    due_at: Date;
    time_zone: string;
    series_id: string;
    created_at: Date | string;
    created_at_us?: string;
  },
  options: {
    trashedOnly: boolean;
    activeSiblings?: ReadonlyArray<SeriesTimeRow>;
    startCursor?: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'>;
  },
): Promise<SeriesTimeRow | null> {
  const actualLocal = todoLocalTime(current.due_at, current.time_zone);
  const currentCreatedAtUs = await resolveCreatedAtUs(ctx, current);
  const currentWithUs = { ...current, created_at_us: currentCreatedAtUs };

  let activeDecisive: SeriesTimeRow | null = null;
  if (options.activeSiblings && options.activeSiblings.length > 0) {
    const priorActive = options.activeSiblings.filter((r) => isPriorRow(r, currentWithUs)).sort(compareRowOrderDesc);
    activeDecisive = findFirstDecisiveDescending(priorActive, actualLocal, current.time_zone);
  }

  let cursor: Pick<SeriesTimeRow, 'id' | 'created_at' | 'created_at_us'> = options.startCursor
    ? { ...options.startCursor, created_at_us: await resolveCreatedAtUs(ctx, options.startCursor) }
    : currentWithUs;

  while (true) {
    const cursorCreatedAtUs = await resolveCreatedAtUs(ctx, cursor);
    let q = ctx.trx
      .selectFrom('ludy_notes.todo')
      .select(['id', 'due_on', 'due_at', 'time_zone', 'created_at', CREATED_AT_US_SQL.as('created_at_us')])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('series_id', '=', current.series_id)
      .where('due_on', 'is not', null)
      .where('due_at', 'is not', null)
      .where('time_zone', '=', current.time_zone)
      .where(sql<boolean>`(created_at, id) < (${cursorCreatedAtUs}::timestamptz, ${cursor.id}::uuid)`);
    if (options.trashedOnly) {
      q = q.where('deleted_at', 'is not', null);
    }
    const page = await q
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(SPRING_FORWARD_SIBLING_LIMIT)
      .execute();

    for (const row of page) {
      if (activeDecisive && isPriorRow(row, activeDecisive)) return activeDecisive;
      if (isDecisiveSpringForwardPrior(actualLocal, current.time_zone, row)) return row;
    }
    if (page.length < SPRING_FORWARD_SIBLING_LIMIT) break;
    cursor = page[page.length - 1]!;
  }
  return activeDecisive;
}

async function resolveSeriesDueTime(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  userId: string,
  current: {
    id: string;
    due_on: string | null;
    due_at: Date | string | null;
    time_zone: string;
    series_id: string | null;
    created_at: Date | string;
    created_at_us?: string;
  },
  activeSiblings: ReadonlyArray<SeriesTimeRow>,
): Promise<string | null> {
  if (current.due_on === null || current.due_at === null || current.series_id === null) return null;
  if (!isSpringForwardDate(current.due_on, current.time_zone)) return null;
  const dueAt = new Date(current.due_at);
  const winner = await fetchSpringForwardSiblings(
    ctx,
    userId,
    {
      id: current.id,
      due_on: current.due_on,
      due_at: dueAt,
      time_zone: current.time_zone,
      series_id: current.series_id,
      created_at: current.created_at,
      ...(current.created_at_us !== undefined ? { created_at_us: current.created_at_us } : {}),
    },
    { trashedOnly: true, activeSiblings },
  );
  return recoverSpringForwardDueTime(
    { dueOn: current.due_on, dueAt, timeZone: current.time_zone },
    winner ? [toSeriesOccurrence(winner)] : [],
  );
}

// How a reminder is told in the audit: its kind and time, never the to-do's text.
const reminderKind = (reminder: TodoReminder) => (typeof reminder === 'string' ? reminder : 'custom');

// The text as stored: empty details are none, and the steps are JSON for the jsonb column.
export const detailsOf = (details: string): string | null => (details.trim() === '' ? null : details);
const checklistOf = (checklist: readonly TodoStep[]): string => JSON.stringify(checklist.map((s) => ({ text: s.text, done: s.done })));

const written = (row: Pick<SummaryRow, 'id' | 'revision'>): TodoWritten => ({ todoId: row.id, revision: row.revision });
const target = (input: { todoId: string }) => ({ type: 'notes.todo', id: input.todoId });

// The caller's keys in order, ties by id; the moved to-do itself left out.
export async function ownKeys(ctx: CommandContext, except: string | null): Promise<Array<{ id: string; sort_key: string }>> {
  let q = ctx.trx.selectFrom('ludy_notes.todo').select(['id', 'sort_key']).where('org_id', '=', ctx.orgId);
  if (except !== null) q = q.where('id', '<>', except);
  return q.orderBy('sort_key').orderBy('id').execute();
}

// Fresh, evenly spread keys for the caller's whole list, in its current order (keys grown long, or two equal).
async function rebalance(
  ctx: CommandContext,
  rows: ReadonlyArray<{ id: string }>,
  includeId: string | null = null,
): Promise<Map<string, string>> {
  const keys = spreadKeys(rows.length);
  const ids = rows.map((r) => r.id);
  const lockIds = includeId !== null && !ids.includes(includeId) ? [...ids, includeId] : ids;
  if (lockIds.length > 0) {
    // Lock all affected rows (and moved row if unlocked) in canonical id ASC order first so multi-row rebalance never deadlocks.
    await lockTodosInOrder(ctx, lockIds);
  }
  if (ids.length > 0) {
    // One statement for the whole list; the update policy still limits it to the caller's own rows.
    await sql`UPDATE ludy_notes.todo AS t SET sort_key = v.key
      FROM unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, key)
      WHERE t.org_id = ${ctx.orgId}::uuid AND t.id = v.id`.execute(ctx.trx);
  }
  return new Map(ids.map((id, i) => [id, keys[i] as string]));
}

// A key between two neighbors of the caller's list (by index in `rows`, -1 or rows.length for an end), giving the list
// fresh keys first when the two are equal or the new key would grow long.
export async function placeBetween(
  ctx: CommandContext,
  rows: Array<{ id: string; sort_key: string }>,
  lo: number,
  hi: number,
  includeId: string | null = null,
): Promise<string> {
  const keyAt = (i: number) => (i < 0 || i >= rows.length ? null : (rows[i] as { sort_key: string }).sort_key);
  const a = keyAt(lo);
  const b = keyAt(hi);
  if (a === null || b === null || a < b) {
    const key = keyBetween(a, b);
    // A key that ends in '0' from elsewhere can leave no room the byte order agrees with; fresh keys then.
    if (key.length <= REBALANCE_AT && (a === null || a < key) && (b === null || key < b)) return key;
  }
  const fresh = await rebalance(ctx, rows, includeId);
  const freshAt = (i: number) => (i < 0 || i >= rows.length ? null : (fresh.get((rows[i] as { id: string }).id) as string));
  return keyBetween(freshAt(lo), freshAt(hi));
}

export async function placeFrontBatch(ctx: CommandContext, count: number): Promise<string[]> {
  if (count <= 0) return [];
  const rows = await ownKeys(ctx, null);
  if (count === 1) return [await placeBetween(ctx, rows, -1, 0)];
  let nextKey = rows[0]?.sort_key ?? null;
  const prependedReversed: string[] = [];
  let fits = true;
  for (let i = count - 1; i >= 0; i -= 1) {
    const key = keyBetween(null, nextKey);
    if (key.length > REBALANCE_AT || (nextKey !== null && key >= nextKey)) {
      fits = false;
      break;
    }
    prependedReversed.push(key);
    nextKey = key;
  }
  if (fits) return prependedReversed.reverse();

  const fresh = spreadKeys(rows.length + count);
  if (rows.length > 0) {
    const ids = rows.map((r) => r.id);
    const tailKeys = fresh.slice(count);
    await lockTodosInOrder(ctx, ids);
    await sql`UPDATE ludy_notes.todo AS t SET sort_key = v.key
      FROM unnest(${ids}::uuid[], ${tailKeys}::text[]) AS v(id, key)
      WHERE t.org_id = ${ctx.orgId}::uuid AND t.id = v.id`.execute(ctx.trx);
  }
  return fresh.slice(0, count);
}

export const todoCreate = defineCommand({
  name: 'notes.todo.create',
  input: zTodoCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoWritten> => {
    const userId = userOf(ctx.actor);
    const readAccessibleSourceNote = async () => {
      const sourceNote = await ctx.trx
        .selectFrom('ludy_notes.note')
        .select(['id', 'tainted'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.sourceNoteId!)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!sourceNote) throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
      return sourceNote;
    };
    let sourceTainted = false;
    if (input.sourceNoteId !== undefined) {
      // Checked under caller RLS with deleted_at IS NULL before any lock: missing, trashed, or private to another
      // member all answer identically with 404 NOTE_NOT_FOUND (no existence oracle). Inherit server-side taint.
      const sourceNote = await readAccessibleSourceNote();
      sourceTainted = sourceNote.tainted;
    }
    const listId = normalizeListId(input.listId);
    // Hold shared notes.erase before todo_list FOR SHARE / todo_sort_order / notes.note so concurrent personalDataErase
    // / private_erase cannot invert (notes.erase -> note -> todo_list) against (todo_list -> notes.note).
    if (input.sourceNoteId !== undefined) {
      await lockNotesEraseShared(ctx);
    }
    await validateTodoListAndSection(ctx, listId, input.sectionId, true);
    await lockTodoSortOrder(ctx, userId);
    if (input.sourceNoteId !== undefined) {
      // Re-verify under shared note lock after waiting on sort-key order so concurrent trash/taint/visibility changes are seen.
      await lockNote(ctx, input.sourceNoteId, true);
      const sourceNote = await readAccessibleSourceNote();
      sourceTainted = sourceNote.tainted;
    }
    // A new to-do goes first in the caller's list.
    const rows = await ownKeys(ctx, null);
    const sortKey = await placeBetween(ctx, rows, -1, 0);
    const when = due(input);
    const remind = remindAt(input.reminder, when, ctx.now);
    const rule = input.recurrence ? normalizeTodoRecurrence(input.recurrence) : null;
    const row = await ctx.trx
      .insertInto('ludy_notes.todo')
      .values({
        org_id: ctx.orgId,
        owner_user_id: userId,
        title: input.title,
        details: detailsOf(input.details),
        checklist: checklistOf(input.checklist),
        priority: input.priority,
        tags: input.tags,
        list_id: listId,
        section_id: input.sectionId,
        ...when,
        deadline_date: input.deadlineDate ?? null,
        remind_at: remind.at,
        reminded_at: remind.passed ? ctx.now : null,
        sort_key: sortKey,
        source_note_id: input.sourceNoteId ?? null,
        recurrence: rule ? JSON.stringify(rule) : null,
        tainted: sourceTainted,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    if (rule !== null) {
      await ctx.trx
        .updateTable('ludy_notes.todo')
        .set({ series_id: row.id })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }
    if (input.link) await insertRecordLink(ctx, { kind: 'todo', id: row.id }, userId, input.link.targetType, input.link.targetId);
    ctx.audit({
      todoId: row.id,
      title: auditValue(TODO, 'title', input.title),
      details: auditValue(TODO, 'details', detailsOf(input.details)),
      checklist: auditValue(TODO, 'checklist', input.checklist.length > 0 ? input.checklist : null),
      priority: input.priority,
      tags: auditValue(TODO, 'tags', input.tags.length > 0 ? input.tags : null),
      ...(listId !== null ? { listId } : {}),
      ...(input.sectionId !== null ? { sectionId: input.sectionId } : {}),
      dueOn: input.dueOn,
      dueTime: input.dueTime !== null,
      ...(input.deadlineDate !== undefined ? { deadlineDate: input.deadlineDate } : {}),
      timeZone: input.timeZone,
      reminder: reminderKind(input.reminder),
      remindAt: remind.at?.toISOString() ?? null,
      ...(rule !== null ? { recurrence: rule, seriesId: row.id } : {}),
      ...(input.sourceNoteId !== undefined ? { sourceNoteId: input.sourceNoteId } : {}),
      ...(sourceTainted ? { tainted: true } : {}),
      ...(input.link ? { target: 'private' as const } : {}),
    });
    return written(row);
  },
});

// Extension Quick Capture to-do (#3560, Notes v2 E4): creates a private (owner_user_id-only) and tainted to-do
// for the caller. Never accepts a link or recurrence from the extension surface, and never leaks sourceUrl in audit.
export const todoQuickCapture = defineCommand({
  name: 'notes.todo.quick_capture',
  input: zTodoQuickCapture,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  extension: { scope: 'notes' },
  handler: async (ctx, input): Promise<TodoWritten> => {
    const userId = userOf(ctx.actor);
    await lockTodoSortOrder(ctx, userId);
    const rows = await ownKeys(ctx, null);
    const sortKey = await placeBetween(ctx, rows, -1, 0);
    const when = due(input);
    const remind = remindAt(input.reminder, when, ctx.now);
    const combinedDetails = formatQuickCaptureDetails(input.details, input.sourceUrl ?? null);
    const storedDetails = detailsOf(combinedDetails);
    const row = await ctx.trx
      .insertInto('ludy_notes.todo')
      .values({
        org_id: ctx.orgId,
        owner_user_id: userId,
        title: input.title,
        details: storedDetails,
        checklist: checklistOf([]),
        priority: 4,
        tags: [],
        list_id: null,
        section_id: null,
        ...when,
        remind_at: remind.at,
        reminded_at: remind.passed ? ctx.now : null,
        sort_key: sortKey,
        source_note_id: null,
        recurrence: null,
        tainted: true,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      todoId: row.id,
      title: auditValue(TODO, 'title', input.title),
      details: auditValue(TODO, 'details', storedDetails),
      dueOn: input.dueOn,
      dueTime: input.dueTime !== null,
      timeZone: input.timeZone,
      reminder: reminderKind(input.reminder),
      remindAt: remind.at?.toISOString() ?? null,
      tainted: true,
    });
    return written(row);
  },
});

// Lock DAG: always acquire ludy_notes.todo FOR UPDATE before touching ludy_kernel.calendar_event.
async function cancelTodoCalendarEvent(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string,
  calendarEventId: string | null,
): Promise<void> {
  if (calendarEventId === null) return;
  await ctx.trx
    .updateTable('ludy_kernel.calendar_event')
    .set({ status: 'cancelled', cancelled_by: userId, cancelled_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', calendarEventId)
    .where('user_id', '=', userId)
    .where('kind', '=', 'todo')
    .where('status', '=', 'active')
    .execute();
}

async function syncTodoCalendarEvent(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string,
  calendarEventId: string | null,
  startsAt: Date | null,
  durationMinutes: number | null,
  timeZone: string,
): Promise<{ calendarEventId: string | null; durationMinutes: number | null }> {
  if (calendarEventId === null) return { calendarEventId: null, durationMinutes: null };
  if (startsAt === null) {
    await cancelTodoCalendarEvent(ctx, userId, calendarEventId);
    return { calendarEventId: null, durationMinutes: null };
  }
  const minutes = durationMinutes ?? 30;
  const endsAt = new Date(startsAt.getTime() + minutes * 60_000);
  const updated = await ctx.trx
    .updateTable('ludy_kernel.calendar_event')
    .set({ starts_at: startsAt, ends_at: endsAt, time_zone: timeZone, title: null })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', calendarEventId)
    .where('user_id', '=', userId)
    .where('kind', '=', 'todo')
    .where('status', '=', 'active')
    .returning('id')
    .executeTakeFirst();
  if (!updated) return { calendarEventId: null, durationMinutes: null };
  return { calendarEventId: updated.id, durationMinutes: minutes };
}

export const todoUpdate = defineCommand({
  name: 'notes.todo.update',
  input: zTodoUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoWritten> => {
    const userId = userOf(ctx.actor);
    const requestedListId = input.listId === undefined ? undefined : normalizeListId(input.listId);
    // Global lock DAG: series advisory lock -> todo_list FOR SHARE -> todo FOR UPDATE.
    await lockTodoSeries(ctx, await seriesLockKey(ctx, input.todoId));
    if (requestedListId !== undefined || input.sectionId !== undefined) {
      let lockListId: string | null = requestedListId ?? null;
      if (requestedListId === undefined) {
        const peek = await ctx.trx
          .selectFrom('ludy_notes.todo')
          .select('list_id')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.todoId)
          .executeTakeFirst();
        if (!peek) throw notFound();
        lockListId = peek.list_id;
      }
      if (lockListId !== null) {
        await validateTodoListAndSection(ctx, lockListId, null, true);
      }
    }
    const before = await load(ctx, input.todoId, true);
    assertNotInTrash(before);
    if (before.revision !== input.revision) throw revisionConflict(before.revision);
    const next = due(input);
    const details = detailsOf(input.details);
    const checklist = checklistOf(input.checklist);
    const nextPriority = input.priority ?? before.priority;
    const nextTags = input.tags ?? before.tags;
    const nextDeadlineDate = input.deadlineDate !== undefined ? input.deadlineDate : before.deadline_date;
    const nextListId = requestedListId !== undefined ? requestedListId : before.list_id;
    const listChanged = nextListId !== before.list_id;
    const nextSectionId =
      input.sectionId !== undefined
        ? input.sectionId
        : listChanged || nextListId === null
          ? null
          : before.section_id;
    if (nextListId === null && nextSectionId !== null) throw sectionNotFound();
    if (listChanged || nextSectionId !== before.section_id) {
      await validateTodoListAndSection(ctx, nextListId, nextSectionId, true);
    }
    const beforeDueAt = before.due_at === null ? null : new Date(before.due_at).getTime();
    const dueMoved = before.due_on !== next.due_on || beforeDueAt !== (next.due_at?.getTime() ?? null) || before.time_zone !== next.time_zone;
    const beforeRemind = before.remind_at === null ? null : new Date(before.remind_at);
    // Without a reminder in the input it stays, unless it was the automatic one of the old due day and time, or there
    // was none for want of a due day: it then follows the new ones.
    const wasAuto =
      beforeRemind === null
        ? before.due_on === null
        : beforeRemind.getTime() === todoAutoReminder({ dueOn: before.due_on, dueAt: beforeDueAt === null ? null : new Date(beforeDueAt), timeZone: before.time_zone })?.getTime();
    const remind = input.reminder !== undefined ? remindAt(input.reminder, next, ctx.now) : dueMoved && wasAuto ? remindAt('auto', next, ctx.now) : null;
    const remindChanged = remind !== null && (beforeRemind?.getTime() ?? null) !== (remind.at?.getTime() ?? null);
    const tagsChanged = before.tags.length !== nextTags.length || before.tags.some((v, i) => v !== nextTags[i]);
    const beforeRecurrence = parseTodoRecurrence(before.recurrence);
    const nextRecurrence =
      input.recurrence === undefined
        ? beforeRecurrence
        : input.recurrence === null
          ? null
          : normalizeTodoRecurrence(input.recurrence);
    const recurrenceChanged = JSON.stringify(beforeRecurrence) !== JSON.stringify(nextRecurrence);
    const assignedSeriesId = nextRecurrence !== null && before.series_id === null ? before.id : null;
    let calendarPatch: { calendar_event_id?: string | null; duration_minutes?: number | null } = {};
    if (before.calendar_event_id !== null && (dueMoved || next.due_at === null)) {
      const synced = await syncTodoCalendarEvent(ctx, userId, before.calendar_event_id, next.due_at, before.duration_minutes, next.time_zone);
      if (synced.calendarEventId !== before.calendar_event_id || synced.durationMinutes !== before.duration_minutes) {
        calendarPatch = { calendar_event_id: synced.calendarEventId, duration_minutes: synced.durationMinutes };
      }
    }
    const changed = [
      ...(before.title !== input.title ? ['title'] : []),
      ...(before.details !== details ? ['details'] : []),
      ...(checklistOf(steps(before.checklist)) !== checklist ? ['checklist'] : []),
      ...(before.priority !== nextPriority ? ['priority'] : []),
      ...(tagsChanged ? ['tags'] : []),
      ...(listChanged ? ['listId'] : []),
      ...(before.section_id !== nextSectionId ? ['sectionId'] : []),
      ...(before.due_on !== next.due_on || beforeDueAt !== (next.due_at?.getTime() ?? null) ? ['due'] : []),
      ...(before.deadline_date !== nextDeadlineDate ? ['deadlineDate'] : []),
      ...(before.time_zone !== next.time_zone ? ['timeZone'] : []),
      ...(remindChanged ? ['reminder'] : []),
      ...(recurrenceChanged ? ['recurrence'] : []),
      ...(calendarPatch.calendar_event_id === null ? ['timeblock'] : []),
    ];
    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      // A new reminder time is sent at that time, unless it has already passed.
      .set({
        title: input.title,
        details,
        checklist,
        priority: nextPriority,
        tags: nextTags,
        list_id: nextListId,
        section_id: nextSectionId,
        ...next,
        deadline_date: nextDeadlineDate,
        ...calendarPatch,
        ...(remind !== null && remindChanged ? { remind_at: remind.at, reminded_at: remind.passed ? ctx.now : null } : {}),
        ...(input.recurrence !== undefined
          ? {
              recurrence: nextRecurrence === null ? null : JSON.stringify(nextRecurrence),
              ...(assignedSeriesId !== null ? { series_id: assignedSeriesId } : {}),
            }
          : {}),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      changed,
      dueOn: next.due_on,
      ...(before.deadline_date !== nextDeadlineDate || nextDeadlineDate !== null ? { deadlineDate: nextDeadlineDate } : {}),
      priority: nextPriority,
      ...(nextListId !== null ? { listId: nextListId } : {}),
      ...(nextSectionId !== null ? { sectionId: nextSectionId } : {}),
      ...(remind !== null && remindChanged ? { remindAt: remind.at?.toISOString() ?? null } : {}),
      ...(assignedSeriesId !== null ? { seriesId: assignedSeriesId } : {}),
    });
    return written(row);
  },
});

async function readReadableSourceNoteId(ctx: CommandContext, sourceNoteId: string): Promise<string | null> {
  const noteRow = await ctx.trx
    .selectFrom('ludy_notes.note')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', sourceNoteId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  return noteRow?.id ?? null;
}

// Marks an open to-do done; if it carries a recurrence rule and `stopSeries` is not set, atomically creates the next
// open occurrence in the same series with reset checklist steps and shifted due/reminder instants.
export const todoComplete = defineCommand({
  name: 'notes.todo.complete',
  input: zTodoComplete,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoCompleteResult> => {
    const userId = userOf(ctx.actor);
    const todoId = input.todoId.toLowerCase();
    // Global lock DAG: notes.erase (S) -> series advisory lock -> todo_list FOR SHARE -> todo_sort_order advisory lock -> notes.note (S) -> todo FOR UPDATE (ordered by id ASC).
    // Holding shared notes.erase upfront prevents concurrent private_erase from deleting a sibling between preSiblings and spawn (#5035).
    const seriesKey = await seriesLockKey(ctx, todoId);
    await lockNotesEraseShared(ctx);
    await lockTodoSeries(ctx, seriesKey);
    const stopSeries = input.stopSeries === true;
    let lockedList: { id: string; sections: unknown } | undefined;
    let precomputedSortKey: string | null = null;
    let preSiblings: SeriesTimeRow[] | null = null;
    let peekCreatedAtUs: string | undefined;
    let lockedSourceNoteId: string | null = null;
    if (!stopSeries) {
      const peek = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select(['id', 'revision', 'status', 'deleted_at', 'list_id', 'recurrence', 'series_id', 'source_note_id', 'created_at', CREATED_AT_US_SQL.as('created_at_us')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', todoId)
        .executeTakeFirst();
      if (!peek) throw notFound();
      assertNotInTrash(peek);
      if (peek.status === 'done') return written(peek);
      if (peek.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Việc này đã được giao hoặc đã hủy');
      peekCreatedAtUs = peek.created_at_us;
      if (peek.recurrence !== null) {
        // Read the series siblings once under lockTodoSeries and reuse them both to skip ownKeys when a newer
        // sibling already exists and to compute the next occurrence date/time if spawning. Precompute only after
        // verifying the locked series row is actually open and non-trashed so no-op retries never rebalance sort keys.
        const peekSeriesId = peek.series_id ?? todoId;
        preSiblings = await ctx.trx
          .selectFrom('ludy_notes.todo')
          .select(['id', 'due_on', 'due_at', 'time_zone', 'created_at', CREATED_AT_US_SQL.as('created_at_us')])
          .where('org_id', '=', ctx.orgId)
          .where('series_id', '=', peekSeriesId)
          .where('id', '<>', todoId)
          .where('deleted_at', 'is', null)
          .execute();
        const peekHasNewerSibling = preSiblings.some((r) => isPriorRow(peek, r));
        if (!peekHasNewerSibling) {
          if (peek.list_id !== null) {
            lockedList = await ctx.trx
              .selectFrom('ludy_notes.todo_list')
              .select(['id', 'sections'])
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', peek.list_id)
              .where('deleted_at', 'is', null)
              .forShare()
              .executeTakeFirst();
          }
          await lockTodoSortOrder(ctx, userId);
          if (peek.source_note_id !== null && (await readReadableSourceNoteId(ctx, peek.source_note_id)) !== null) {
            // Check caller RLS read access before acquiring shared per-note lock (and re-check after locking before insert)
            // so unreadable/private source notes never wait on author locks; acquire before placeBetween (rebalance takes todo FOR UPDATE).
            await lockNote(ctx, peek.source_note_id, true);
            lockedSourceNoteId = peek.source_note_id;
          }
          const preRows = await ownKeys(ctx, null);
          const at = preRows.findIndex((r) => r.id === todoId);
          precomputedSortKey =
            at >= 0
              ? await placeBetween(ctx, preRows, at, at + 1, todoId)
              : await placeBetween(ctx, preRows, -1, 0, todoId);
        }
      }
    }
    let lockedOpenSiblings: Array<{ id: string; recurrence: unknown; updated_at: Date | string }> = [];
    let lockedMaxUpdatedMs = ctx.now.getTime();
    if (stopSeries) {
      // Pre-lock todoId plus all open recurring siblings in canonical id ASC order in one query so
      // concurrent multi-row operations (e.g. todoListDelete, todoListUpdate, todoReschedule) stay deadlock-free.
      const locked = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select(['id', 'series_id', 'status', 'deleted_at', 'recurrence', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where((eb) =>
          eb.or([
            eb('id', '=', todoId),
            eb.and([
              eb('series_id', '=', seriesKey),
              eb('status', '=', 'open'),
              eb('deleted_at', 'is', null),
              eb('recurrence', 'is not', null),
            ]),
          ]),
        )
        .orderBy('id')
        .forUpdate()
        .execute();
      for (const r of locked) {
        const ms = new Date(r.updated_at).getTime();
        if (ms > lockedMaxUpdatedMs) lockedMaxUpdatedMs = ms;
      }
      lockedOpenSiblings = locked
        .filter(
          (r) =>
            r.id !== todoId &&
            r.series_id === seriesKey &&
            r.status === 'open' &&
            r.deleted_at === null &&
            r.recurrence !== null,
        )
        .map((r) => ({ id: r.id, recurrence: r.recurrence, updated_at: r.updated_at }));
    }
    const before = await load(ctx, todoId, !stopSeries);
    assertNotInTrash(before);
    if (before.status === 'done') return written(before);
    if (before.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Việc này đã được giao hoặc đã hủy');

    const beforeUpdatedMs = new Date(before.updated_at).getTime();
    if (beforeUpdatedMs > lockedMaxUpdatedMs) lockedMaxUpdatedMs = beforeUpdatedMs;
    // Share one monotonic timestamp across done_at and stopped siblings so todoReopen without restoreSiblings matches before.done_at even after a lock wait.
    const completionAt = lockedMaxUpdatedMs > ctx.now.getTime() ? new Date(lockedMaxUpdatedMs + 1) : ctx.now;

    const rule = parseTodoRecurrence(before.recurrence);
    const seriesId = rule !== null ? (before.series_id ?? before.id) : before.series_id;

    if (before.calendar_event_id !== null) {
      await cancelTodoCalendarEvent(ctx, userId, before.calendar_event_id);
    }

    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      .set({
        status: 'done',
        done_at: completionAt,
        ...(before.calendar_event_id !== null || before.duration_minutes !== null
          ? { calendar_event_id: null, duration_minutes: null }
          : {}),
        ...(rule !== null && before.series_id === null && seriesId !== null ? { series_id: seriesId } : {}),
        ...(stopSeries && rule !== null ? { recurrence: null } : {}),
        revision: before.revision + 1,
        updated_at: completionAt,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();

    const stoppedSiblings: TodoStoppedSibling[] = [];
    if (stopSeries && rule !== null && seriesId !== null) {
      // Capture each already-locked open sibling's prior recurrence rule before clearing so undo restores accurately.
      for (const sib of lockedOpenSiblings) {
        const sibRule = parseTodoRecurrence(sib.recurrence);
        if (sibRule !== null) stoppedSiblings.push({ todoId: sib.id, recurrence: sibRule });
      }
      if (lockedOpenSiblings.length > 0) {
        await ctx.trx
          .updateTable('ludy_notes.todo')
          .set({ recurrence: null, revision: sql<number>`revision + 1`, updated_at: completionAt })
          .where('org_id', '=', ctx.orgId)
          .where(
            'id',
            'in',
            lockedOpenSiblings.map((s) => s.id),
          )
          .execute();
      }
    }

    let nextTodoId: string | null = null;
    let nextDueOn: string | null = null;
    if (rule !== null && !stopSeries && seriesId !== null) {
      const anchorDate = before.due_on ?? zonedDate(before.time_zone, ctx.now.getTime());
      const beforeCursor = {
        id: before.id,
        created_at: before.created_at,
        ...(peekCreatedAtUs !== undefined ? { created_at_us: peekCreatedAtUs } : {}),
      };
      const siblings =
        preSiblings ??
        (await ctx.trx
          .selectFrom('ludy_notes.todo')
          .select(['id', 'due_on', 'due_at', 'time_zone', 'created_at', CREATED_AT_US_SQL.as('created_at_us')])
          .where('org_id', '=', ctx.orgId)
          .where('series_id', '=', seriesId)
          .where('id', '<>', before.id)
          .where('deleted_at', 'is', null)
          .execute());

      // Do not spawn if a newer non-deleted occurrence already exists in the series (reopened old rows must not
      // duplicate the series, whereas older reopened rows do not block a newer occurrence from spawning ahead).
      const hasNewerSibling = siblings.some((r) => isPriorRow(beforeCursor, r));

      if (!hasNewerSibling) {
        const occupied = new Set(siblings.map((r) => r.due_on).filter((d): d is string => d !== null));
        // Lock in original month day before skipping occupied historical dates so short months never shift the target day.
        const anchorDay = Number(anchorDate.split('-')[2]);
        let candidate = nextTodoOccurrenceDate(rule, anchorDate);
        const firstDay = Number(candidate.split('-')[2]);
        const stepRule =
          rule.freq === 'monthly' && rule.byMonthDay === undefined && anchorDay > firstDay
            ? { ...rule, byMonthDay: anchorDay }
            : rule;
        // Since nextTodoOccurrenceDate advances strictly monotonically, at most occupied.size skips reach an open date.
        for (let step = 0; step <= occupied.size && occupied.has(candidate); step++) {
          const advanced = nextTodoOccurrenceDate(stepRule, candidate);
          if (advanced <= candidate) break;
          candidate = advanced;
        }
        if (occupied.has(candidate)) {
          throw new DomainError('CONFLICT', 409, 'Không tính được ngày lặp tiếp theo hợp lệ');
        }
        {
          nextDueOn = candidate;
          const candidateDay = Number(candidate.split('-')[2]);
          const spawnedRule =
            stepRule.freq === 'monthly' && stepRule.byMonthDay === undefined && anchorDay > candidateDay
              ? { ...stepRule, byMonthDay: anchorDay }
              : stepRule;
          const dueTime = await resolveSeriesDueTime(
            ctx,
            userId,
            {
              ...before,
              series_id: seriesId,
              ...(peekCreatedAtUs !== undefined ? { created_at_us: peekCreatedAtUs } : {}),
            },
            siblings,
          );
          const shifted = shiftTodoSchedule(
            {
              dueOn: before.due_on,
              dueAt: before.due_at === null ? null : new Date(before.due_at),
              dueTime,
              timeZone: before.time_zone,
              remindAt: before.remind_at === null ? null : new Date(before.remind_at),
            },
            candidate,
          );
          const resetChecklist = checklistOf(steps(before.checklist).map((s) => ({ text: s.text, done: false })));
          let readableSourceNoteId: string | null = null;
          if (before.source_note_id !== null && before.source_note_id === lockedSourceNoteId) {
            readableSourceNoteId = await readReadableSourceNoteId(ctx, before.source_note_id);
          }
          if (precomputedSortKey === null) {
            throw new DomainError('CONFLICT', 409, 'Chuỗi việc lặp vừa thay đổi; vui lòng thử lại');
          }
          const sortKey = precomputedSortKey;
          let nextListId: string | null = before.list_id;
          let nextSectionId: string | null = before.section_id;
          if (nextListId !== null) {
            if (!lockedList || lockedList.id !== nextListId) {
              nextListId = null;
              nextSectionId = null;
            } else if (nextSectionId !== null && !parseSections(lockedList.sections).some((s) => s.id === nextSectionId)) {
              nextSectionId = null;
            }
          }
          const nextRow = await ctx.trx
            .insertInto('ludy_notes.todo')
            .values({
              org_id: ctx.orgId,
              owner_user_id: userId,
              title: before.title,
              details: before.details,
              checklist: resetChecklist,
              status: 'open',
              priority: before.priority,
              tags: before.tags,
              list_id: nextListId,
              section_id: nextSectionId,
              due_on: shifted.dueOn,
              due_at: shifted.dueAt,
              // Do not copy an old hard deadline onto a future recurring occurrence (#6949).
              deadline_date: null,
              duration_minutes: null,
              time_zone: before.time_zone,
              remind_at: shifted.remindAt,
              reminded_at: passedAt(shifted.remindAt, ctx.now),
              sort_key: sortKey,
              source_note_id: readableSourceNoteId,
              source_meeting_id: before.source_meeting_id ?? null,
              recurrence: JSON.stringify(spawnedRule),
              series_id: seriesId,
              tainted: before.tainted,
              created_at: ctx.now,
              updated_at: ctx.now,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          nextTodoId = nextRow.id;
        }
      }
    }

    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      status: 'done',
      previousStatus: before.status,
      ...(seriesId !== null ? { seriesId } : {}),
      ...(stopSeries ? { stopSeries: true } : {}),
      ...(nextTodoId !== null ? { nextTodoId, nextDueOn } : {}),
    });
    return {
      ...written(row),
      ...(nextTodoId !== null ? { nextTodoId, nextDueOn } : {}),
      ...(stopSeries && rule !== null ? { stoppedRecurrence: rule } : {}),
      ...(stoppedSiblings.length > 0 ? { stoppedSiblings } : {}),
    };
  },
});

export const todoReopen = defineCommand({
  name: 'notes.todo.reopen',
  input: zTodoReopen,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoWritten> => {
    userOf(ctx.actor);
    const todoId = input.todoId.toLowerCase();
    const undoNextTodoId = input.undoNextTodoId?.toLowerCase();
    if (undoNextTodoId !== undefined && undoNextTodoId === todoId) {
      throw new DomainError('TODO_UNDO_SERIES_ADVANCED', 409, 'Lượt kế tiếp đã được chỉnh sửa hoặc xử lý rồi');
    }
    // Acquire series advisory lock(s) in canonical order before taking FOR UPDATE row locks.
    const primarySeriesKey = await seriesLockKey(ctx, todoId);
    const seriesKeys = [primarySeriesKey];
    if (undoNextTodoId !== undefined) {
      seriesKeys.push(await seriesLockKey(ctx, undoNextTodoId));
    }
    for (const key of [...new Set(seriesKeys)].sort()) {
      await lockTodoSeries(ctx, key);
    }
    const restoredRule = input.restoreRecurrence ? normalizeTodoRecurrence(input.restoreRecurrence) : null;
    // When restoring recurrence, pre-lock todoId, optional undoNextTodoId, and candidate open siblings
    // in one canonical ORDER BY id FOR UPDATE query so no subsequent FOR UPDATE scan can invert lock order.
    const prelockedRows =
      restoredRule !== null
        ? await ctx.trx
            .selectFrom('ludy_notes.todo')
            .select(['id', 'series_id', 'status', 'deleted_at', 'recurrence', 'updated_at', 'due_on'])
            .where('org_id', '=', ctx.orgId)
            .where((eb) => {
              const branches = [
                eb('id', '=', todoId),
                eb.and([
                  eb('series_id', '=', primarySeriesKey),
                  eb('status', '=', 'open'),
                  eb('deleted_at', 'is', null),
                  eb('recurrence', 'is', null),
                ]),
              ];
              if (undoNextTodoId !== undefined) branches.push(eb('id', '=', undoNextTodoId));
              return eb.or(branches);
            })
            .orderBy('id')
            .forUpdate()
            .execute()
        : [];
    // Lock rows in canonical UUID order when undoing a recurring spawn atomically to stay deadlock-free.
    let before: SummaryRow & { details: string | null };
    let nextRow: (SummaryRow & { details: string | null }) | undefined;
    if (restoredRule !== null) {
      before = await load(ctx, todoId, false);
      if (undoNextTodoId !== undefined) nextRow = await load(ctx, undoNextTodoId, false);
    } else if (undoNextTodoId !== undefined && undoNextTodoId < todoId) {
      nextRow = await load(ctx, undoNextTodoId, true);
      before = await load(ctx, todoId, true);
    } else {
      before = await load(ctx, todoId, true);
      if (undoNextTodoId !== undefined) nextRow = await load(ctx, undoNextTodoId, true);
    }

    assertNotInTrash(before);
    if (input.expectedRevision !== undefined && before.revision !== input.expectedRevision) {
      throw revisionConflict(before.revision);
    }
    if (undoNextTodoId !== undefined) {
      if (before.status !== 'done') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Việc này đã được mở lại hoặc thay đổi');
      if (!nextRow) throw new DomainError('TODO_UNDO_SERIES_ADVANCED', 409, 'Lượt kế tiếp đã được chỉnh sửa hoặc xử lý rồi');
      const existingLink = await ctx.trx
        .selectFrom('ludy_notes.link')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('todo_id', '=', undoNextTodoId)
        .executeTakeFirst();
      const nextEdited =
        nextRow.deleted_at !== null ||
        nextRow.status !== 'open' ||
        nextRow.revision !== 1 ||
        new Date(nextRow.updated_at).getTime() !== new Date(nextRow.created_at).getTime() ||
        existingLink !== undefined ||
        before.series_id === null ||
        nextRow.series_id !== before.series_id;
      if (nextEdited) {
        throw new DomainError('TODO_UNDO_SERIES_ADVANCED', 409, 'Lượt kế tiếp đã được chỉnh sửa hoặc xử lý rồi');
      }
      await ctx.trx
        .updateTable('ludy_notes.todo')
        .set({ deleted_at: ctx.now, revision: nextRow.revision + 1, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', undoNextTodoId)
        .execute();
    } else {
      if (before.status === 'open') return written(before);
      if (before.status !== 'done') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Việc này đã được giao hoặc đã hủy');
    }

    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      .set({
        status: 'open',
        done_at: null,
        reminded_at: reminderPassed(ctx.now),
        ...(restoredRule !== null
          ? {
              recurrence: JSON.stringify(restoredRule),
              ...(before.series_id === null ? { series_id: before.id } : {}),
            }
          : {}),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();

    let restoredSiblings = 0;
    if (restoredRule !== null && before.series_id !== null && before.recurrence === null) {
      // If stopSeries cleared an active open sibling in the same transaction, restore each matching sibling's own rule.
      // Explicit restoreSiblings entries remain eligible after non-revision link touches (touchTodo on sibling or target),
      // while callers omitting restoreSiblings match against before.done_at (the stopSeries transaction timestamp).
      const restoreById = new Map((input.restoreSiblings ?? []).map((entry) => [entry.todoId.toLowerCase(), normalizeTodoRecurrence(entry.recurrence)]));
      const stoppedAtMs = before.done_at !== null ? new Date(before.done_at).getTime() : new Date(before.updated_at).getTime();
      const candidateSiblings = prelockedRows.filter(
        (r) =>
          r.series_id === before.series_id &&
          r.id !== row.id &&
          r.id !== undoNextTodoId &&
          r.status === 'open' &&
          r.deleted_at === null &&
          r.recurrence === null &&
          (restoreById.has(r.id)
            ? new Date(r.updated_at).getTime() >= stoppedAtMs
            : input.restoreSiblings === undefined && new Date(r.updated_at).getTime() === stoppedAtMs),
      );
      const anchorDay = before.due_on !== null ? Number(before.due_on.split('-')[2]) : null;
      for (const sib of candidateSiblings) {
        let sibRule: TodoRecurrence | undefined = restoreById.get(sib.id);
        if (sibRule === undefined && input.restoreSiblings === undefined) {
          const sibDay = sib.due_on !== null ? Number(sib.due_on.split('-')[2]) : null;
          sibRule =
            restoredRule.freq === 'monthly' && restoredRule.byMonthDay === undefined && anchorDay !== null && sibDay !== null && anchorDay > sibDay
              ? { ...restoredRule, byMonthDay: anchorDay }
              : restoredRule;
        }
        if (sibRule === undefined) continue;
        await ctx.trx
          .updateTable('ludy_notes.todo')
          .set({ recurrence: JSON.stringify(sibRule), revision: sql<number>`revision + 1`, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', sib.id)
          .execute();
        restoredSiblings++;
      }
    }

    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      status: 'open',
      previousStatus: before.status,
      ...(undoNextTodoId !== undefined ? { undoNextTodoId } : {}),
      ...(restoredRule !== null ? { restoredRecurrence: true } : {}),
      ...(restoredSiblings > 0 ? { restoredSiblings } : {}),
    });
    return written(row);
  },
});

// Moves one or more of the caller's open to-dos to `dueOn`, preserving each item's due time-of-day in its own time
// zone and shifting its reminder proportionately, while keeping manual sort order intact and auditing ids/counts only.
export const todoReschedule = defineCommand({
  name: 'notes.todo.reschedule',
  input: zTodoReschedule,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.todo', id: input.todoIds[0] ?? '' }),
  handler: async (ctx, input): Promise<TodoRescheduled> => {
    const userId = userOf(ctx.actor);
    // Acquire series advisory locks in canonical order before FOR UPDATE so bulk reschedule and stopSeries never deadlock.
    const metaRows = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select(['id', 'series_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', input.todoIds)
      .execute();
    if (metaRows.length !== input.todoIds.length) throw notFound();
    const seriesKeys = [...new Set(metaRows.map((r) => r.series_id ?? r.id))].sort();
    for (const key of seriesKeys) {
      await lockTodoSeries(ctx, key);
    }
    const rows = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select([
        'id',
        'status',
        'due_on',
        'due_at',
        'time_zone',
        'duration_minutes',
        'calendar_event_id',
        'remind_at',
        'revision',
        'deleted_at',
        'series_id',
        'created_at',
        CREATED_AT_US_SQL.as('created_at_us'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', input.todoIds)
      .orderBy('id')
      .forUpdate()
      .execute();
    if (rows.length !== input.todoIds.length) throw notFound();
    for (const row of rows) {
      assertNotInTrash(row);
      if (input.expectedRevision !== undefined && row.revision !== input.expectedRevision) {
        throw revisionConflict(row.revision);
      }
      if (row.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Chỉ đổi lịch được việc chưa xong');
    }
    const springTargets = rows.filter(
      (r): r is typeof r & { series_id: string; due_on: string; due_at: Date | string } =>
        r.series_id !== null && r.due_on !== null && r.due_at !== null && isSpringForwardDate(r.due_on, r.time_zone),
    );
    const siblingsByPair = new Map<string, SeriesTimeRow[]>();
    if (springTargets.length > 0) {
      const pairMax = new Map<string, { id: string; seriesId: string; timeZone: string; created_at: Date | string; created_at_us: string }>();
      for (const targetRow of springTargets) {
        const pairKey = `${targetRow.series_id}:${targetRow.time_zone}`;
        const existing = pairMax.get(pairKey);
        if (!existing || compareRowOrderDesc(targetRow, existing) < 0) {
          pairMax.set(pairKey, {
            id: targetRow.id,
            seriesId: targetRow.series_id,
            timeZone: targetRow.time_zone,
            created_at: targetRow.created_at,
            created_at_us: targetRow.created_at_us,
          });
        }
      }
      const pairs = [...pairMax.values()];
      const pairSeriesIds = pairs.map((p) => p.seriesId);
      const pairTimeZones = pairs.map((p) => p.timeZone);
      const pairCreatedAtsUs = pairs.map((p) => p.created_at_us);
      const pairMaxIds = pairs.map((p) => p.id);
      const { rows: fetched } = await sql<SeriesTimeRow & { series_id: string }>`
        SELECT t.series_id, p.id, p.due_on, p.due_at, p.time_zone, p.created_at, p.created_at_us
        FROM ROWS FROM (
          pg_catalog.unnest(${pairSeriesIds}::uuid[]),
          pg_catalog.unnest(${pairTimeZones}::text[]),
          pg_catalog.unnest(${pairCreatedAtsUs}::timestamptz[]),
          pg_catalog.unnest(${pairMaxIds}::uuid[])
        ) AS t(series_id, time_zone, created_at, max_id)
        CROSS JOIN LATERAL (
          SELECT
            s.id,
            s.due_on,
            s.due_at,
            s.time_zone,
            s.created_at,
            pg_catalog.to_char(s.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us
          FROM ludy_notes.todo s
          WHERE s.org_id = ${ctx.orgId}::uuid
            AND s.owner_user_id = ${userId}::uuid
            AND s.series_id = t.series_id
            AND s.due_on IS NOT NULL
            AND s.due_at IS NOT NULL
            AND s.time_zone = t.time_zone
            AND (s.created_at, s.id) < (t.created_at, t.max_id)
          ORDER BY s.created_at DESC, s.id DESC
          LIMIT ${SPRING_FORWARD_SIBLING_LIMIT}
        ) AS p`.execute(ctx.trx);
      for (const item of fetched) {
        const pairKey = `${item.series_id}:${item.time_zone}`;
        const list = siblingsByPair.get(pairKey) ?? [];
        list.push(item);
        siblingsByPair.set(pairKey, list);
      }
      for (const list of siblingsByPair.values()) {
        list.sort(compareRowOrderDesc);
      }
    }
    // Compute every shifted schedule against the pre-update series snapshot so earlier writes in the batch never alter later rows' lookups.
    const plannedUpdates: Array<{ row: (typeof rows)[number]; shifted: ReturnType<typeof shiftTodoSchedule> }> = [];
    for (const row of rows) {
      let dueTime: string | null = null;
      if (row.series_id !== null && row.due_on !== null && row.due_at !== null && isSpringForwardDate(row.due_on, row.time_zone)) {
        const dueAt = new Date(row.due_at);
        const actualLocal = todoLocalTime(dueAt, row.time_zone);
        const pairKey = `${row.series_id}:${row.time_zone}`;
        const windowRows = siblingsByPair.get(pairKey) ?? [];
        let winner = findFirstDecisiveDescending(windowRows, actualLocal, row.time_zone, row);
        if (!winner && windowRows.length >= SPRING_FORWARD_SIBLING_LIMIT) {
          const tail = windowRows[windowRows.length - 1]!;
          const startCursor = !isPriorRow(row, tail) ? tail : row;
          winner = await fetchSpringForwardSiblings(
            ctx,
            userId,
            {
              id: row.id,
              due_on: row.due_on,
              due_at: dueAt,
              time_zone: row.time_zone,
              series_id: row.series_id,
              created_at: row.created_at,
              created_at_us: row.created_at_us,
            },
            { trashedOnly: false, startCursor },
          );
        }
        dueTime = recoverSpringForwardDueTime(
          { dueOn: row.due_on, dueAt, timeZone: row.time_zone },
          winner ? [toSeriesOccurrence(winner)] : [],
        );
      }
      const shifted = shiftTodoSchedule(
        {
          dueOn: row.due_on,
          dueAt: row.due_at === null ? null : new Date(row.due_at),
          dueTime,
          timeZone: row.time_zone,
          remindAt: row.remind_at === null ? null : new Date(row.remind_at),
        },
        input.dueOn,
      );
      plannedUpdates.push({ row, shifted });
    }
    const clearedCalendarIds = new Set<string>();
    const calendarSyncs = plannedUpdates
      .filter((u): u is typeof u & { row: (typeof rows)[number] & { calendar_event_id: string } } => u.row.calendar_event_id !== null)
      .sort((a, b) => (a.row.calendar_event_id < b.row.calendar_event_id ? -1 : a.row.calendar_event_id > b.row.calendar_event_id ? 1 : 0));
    for (const { row, shifted } of calendarSyncs) {
      const synced = await syncTodoCalendarEvent(ctx, userId, row.calendar_event_id, shifted.dueAt, row.duration_minutes, row.time_zone);
      if (synced.calendarEventId === null) clearedCalendarIds.add(row.id);
    }
    for (const { row, shifted } of plannedUpdates) {
      await ctx.trx
        .updateTable('ludy_notes.todo')
        .set({
          due_on: shifted.dueOn,
          due_at: shifted.dueAt,
          ...(clearedCalendarIds.has(row.id) ? { calendar_event_id: null, duration_minutes: null } : {}),
          remind_at: shifted.remindAt,
          reminded_at: passedAt(shifted.remindAt, ctx.now),
          revision: row.revision + 1,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    }
    const updatedIds = rows.map((r) => r.id);
    ctx.audit({ todoIds: updatedIds, count: updatedIds.length, dueOn: input.dueOn });
    return { updated: updatedIds.length, todoIds: updatedIds };
  },
});

// Moves a to-do right before or after another of the caller's. The anchor is read through the row policies, so it is
// the caller's own; only the moved to-do's key changes, unless the list needs fresh keys.
export const todoReorder = defineCommand({
  name: 'notes.todo.reorder',
  input: zTodoReorder,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoWritten> => {
    const userId = userOf(ctx.actor);
    await lockTodoSortOrder(ctx, userId);
    const peek = await load(ctx, input.todoId, false);
    assertNotInTrash(peek);
    const rows = await ownKeys(ctx, input.todoId);
    const at = rows.findIndex((r) => r.id === input.anchorId);
    if (at < 0) throw notFound();
    const key =
      input.place === 'before'
        ? await placeBetween(ctx, rows, at - 1, at, input.todoId)
        : await placeBetween(ctx, rows, at, at + 1, input.todoId);
    const moved = await load(ctx, input.todoId, true);
    assertNotInTrash(moved);
    await ctx.trx.updateTable('ludy_notes.todo').set({ sort_key: key }).where('org_id', '=', ctx.orgId).where('id', '=', input.todoId).execute();
    ctx.audit({ todoId: input.todoId, place: input.place, anchorId: input.anchorId });
    return written(moved);
  },
});

// To the trash, which the daily job empties after TODO_TRASH_DAYS, and back.
function trashCommand(name: string, toTrash: boolean) {
  return defineCommand({
    name,
    input: zTodoRef,
    risk: 'R1',
    sideEffect: 'internal',
    access: WRITERS,
    target,
    handler: async (ctx, input): Promise<TodoWritten> => {
      const userId = userOf(ctx.actor);
      const meta = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select(['id', 'owner_user_id', 'series_id', 'recurrence', 'source_action_item_id', 'deleted_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.todoId)
        .executeTakeFirst();
      if (meta && (meta.series_id !== null || meta.recurrence !== null)) {
        await lockTodoSeries(ctx, meta.series_id ?? meta.id);
      }
      if (!toTrash && meta && meta.deleted_at !== null && meta.source_action_item_id !== null) {
        await lockTodoSortOrder(ctx, meta.owner_user_id);
      }
      const before = await load(ctx, input.todoId, true);
      if ((before.deleted_at !== null) === toTrash) return written(before);
      if (toTrash && before.calendar_event_id !== null) {
        await cancelTodoCalendarEvent(ctx, userId, before.calendar_event_id);
      }
      const ownerUserId = meta?.owner_user_id;
      const sourceActionItemId = before.source_action_item_id;
      if (!toTrash && sourceActionItemId !== null && ownerUserId) {
        const activeReplacement = await ctx.trx
          .selectFrom('ludy_notes.todo')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('owner_user_id', '=', ownerUserId)
          .where('source_action_item_id', '=', sourceActionItemId)
          .where('deleted_at', 'is', null)
          .where('id', '<>', input.todoId)
          .executeTakeFirst();
        if (activeReplacement) {
          throw new DomainError(
            'ACTION_ITEM_TODO_ALREADY_EXISTS',
            409,
            'Bạn đã có việc cá nhân đang hoạt động cho mục cuộc họp này; hãy xóa việc đó trước khi khôi phục',
          );
        }
      }
      await sql`SAVEPOINT todo_restore_uq`.execute(ctx.trx);
      try {
        await ctx.trx
          .updateTable('ludy_notes.todo')
          .set({
            deleted_at: toTrash ? ctx.now : null,
            ...(toTrash ? { calendar_event_id: null, duration_minutes: null } : { reminded_at: reminderPassed(ctx.now) }),
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.todoId)
          .execute();
        await sql`RELEASE SAVEPOINT todo_restore_uq`.execute(ctx.trx);
      } catch (error: unknown) {
        await sql`ROLLBACK TO SAVEPOINT todo_restore_uq`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT todo_restore_uq`.execute(ctx.trx);
        const pgErr = error as { code?: string; constraint?: string } | null | undefined;
        if (pgErr?.code === '23505' && pgErr.constraint === 'todo_source_action_item_uq') {
          throw new DomainError(
            'ACTION_ITEM_TODO_ALREADY_EXISTS',
            409,
            'Bạn đã có việc cá nhân đang hoạt động cho mục cuộc họp này; hãy xóa việc đó trước khi khôi phục',
          );
        }
        throw error;
      }
      ctx.audit({ todoId: input.todoId, changed: ['deletedAt'] });
      return written(before);
    },
  });
}

export const todoDelete = trashCommand('notes.todo.delete', true);
export const todoRestore = trashCommand('notes.todo.restore', false);

// When the task of a handed-over to-do is due: the to-do's time, or else the end of its due day in its time zone.
function taskDue(row: Pick<SummaryRow, 'due_on' | 'due_at' | 'time_zone'>): Date | null {
  if (row.due_at !== null) return new Date(row.due_at);
  return row.due_on === null ? null : todoDueInstant(row.due_on, '23:59', row.time_zone);
}

// Hands an open to-do over to a position (notes.md §3.1, step N5, #1674): kernel.task.create_from_todo creates the task in this
// transaction, with the title and description the member confirmed and a `notes.todo` source_ref of its own, and the
// to-do becomes `handed_over` with the task's id. Nothing of the to-do reaches the task but that confirmed text and
// its due time: not its details unless the member put them in the description, not its steps, not its links. The
// audit row and the event carry ids and markers only.
export const todoHandOver = defineCommand({
  name: 'notes.todo.hand_over',
  input: zTodoHandOver,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoHandedOver> => {
    const userId = userOf(ctx.actor);
    const before = await load(ctx, input.todoId, true);
    assertNotInTrash(before);
    if (before.revision !== input.revision) throw revisionConflict(before.revision);
    if (before.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Chỉ giao được việc chưa xong');
    if (input.projectId !== undefined && !ctx.installed('projects')) {
      throw new DomainError('PROJECT_NOT_FOUND', 404, 'Mô-đun Dự án chưa được bật');
    }
    const { tainted } = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select('tainted')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.todoId)
      .executeTakeFirstOrThrow();
    if (before.calendar_event_id !== null) {
      await cancelTodoCalendarEvent(ctx, userId, before.calendar_event_id);
    }
    const description = detailsOf(input.description);
    const { taskId } = await ctx.run<{ taskId: string }>('kernel.task.create_from_todo', {
      todoId: input.todoId,
      title: input.title,
      description,
      positionId: input.positionId,
      due: taskDue(before)?.toISOString() ?? null,
      tainted,
    });
    if (input.projectId !== undefined) {
      await ctx.run('projects.task.add', { projectId: input.projectId, taskId });
    }
    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      .set({
        status: 'handed_over',
        task_id: taskId,
        calendar_event_id: null,
        duration_minutes: null,
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      taskId,
      positionId: input.positionId,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      title: auditValue(TODO, 'title', input.title),
      description: auditValue(TODO, 'details', description),
    });
    await ctx.emit('notes.todo.handed_over', { todoId: row.id, taskId });
    return { ...written(row), taskId };
  },
});

// Creates owner-only personal to-dos from reviewed or published meeting action items (#6750, ADR-0067),
// idempotent per (org_id, owner_user_id, source_action_item_id). Audit records counts/ids only, never text or meetingId.
export const todoFromMeetingActionItem = defineCommand({
  name: 'notes.todo.from_meeting_action_item',
  input: zTodoFromMeetingActionItemCommand,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoFromMeetingActionItemsResult> => {
    const userId = userOf(ctx.actor);
    let meetingRes;
    try {
      meetingRes = await ctx.query<MeetingDetail>('meetings.meeting.get', { meetingId: input.meetingId });
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MODULE_OFF') {
        throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
      }
      throw error;
    }
    if (meetingRes.status !== 'ok') {
      throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
    }

    const deduped: Array<z.infer<typeof zTodoFromMeetingActionItemCommand>['items'][number]> = [];
    const seen = new Set<string>();
    for (const entry of input.items) {
      const key = entry.actionItemId.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push({ ...entry, actionItemId: key });
    }

    await lockNotesEraseShared(ctx);
    await lockTodoSortOrder(ctx, userId);

    const actionItemIds = deduped.map((d) => d.actionItemId);
    const existingRows = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select(['id', 'revision', 'source_meeting_id', 'source_action_item_id'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('source_action_item_id', 'in', actionItemIds)
      .where('deleted_at', 'is', null)
      .execute();
    const existingByItem = new Map<string, { todoId: string; revision: number }>();
    for (const r of existingRows) {
      if (r.source_action_item_id === null) continue;
      if (r.source_meeting_id?.toLowerCase() !== input.meetingId.toLowerCase()) {
        throw new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Không tìm thấy việc cần làm trong cuộc họp này');
      }
      existingByItem.set(r.source_action_item_id.toLowerCase(), { todoId: r.id, revision: r.revision });
    }

    const toCreate = deduped.filter((d) => !existingByItem.has(d.actionItemId));
    const canonicalMeetingIdByItem = new Map<string, string>();
    for (const entry of toCreate) {
      let src;
      try {
        src = await ctx.query<{ meetingId: string }>('meetings.action_item.source', { itemId: entry.actionItemId });
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
        }
        if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
          throw new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Không tìm thấy việc cần làm trong cuộc họp này');
        }
        throw error;
      }
      if (src.status !== 'ok') {
        throw new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');
      }
      if (src.value.meetingId.toLowerCase() !== input.meetingId.toLowerCase()) {
        throw new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Không tìm thấy việc cần làm trong cuộc họp này');
      }
      canonicalMeetingIdByItem.set(entry.actionItemId, src.value.meetingId);
    }
    const sortKeys = await placeFrontBatch(ctx, toCreate.length);
    const createdByItem = new Map<string, { todoId: string; revision: number }>();

    for (let i = 0; i < toCreate.length; i += 1) {
      const entry = toCreate[i]!;
      const canonicalMeetingId = canonicalMeetingIdByItem.get(entry.actionItemId)!;
      const when = due({ dueOn: entry.dueOn, dueTime: null, timeZone: input.timeZone });
      const remind = remindAt('auto', when, ctx.now);
      const row = await ctx.trx
        .insertInto('ludy_notes.todo')
        .values({
          org_id: ctx.orgId,
          owner_user_id: userId,
          title: entry.title,
          details: null,
          checklist: checklistOf([]),
          priority: 4,
          tags: [],
          list_id: null,
          section_id: null,
          ...when,
          remind_at: remind.at,
          reminded_at: remind.passed ? ctx.now : null,
          sort_key: sortKeys[i]!,
          source_note_id: null,
          source_meeting_id: canonicalMeetingId,
          source_action_item_id: entry.actionItemId,
          recurrence: null,
          tainted: entry.tainted,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'revision'])
        .executeTakeFirstOrThrow();

      await ctx.trx
        .insertInto('ludy_notes.link')
        .values({
          org_id: ctx.orgId,
          note_id: null,
          todo_id: row.id,
          target_type: 'meetings.meeting',
          target_id: canonicalMeetingId,
          party_id: null,
          file_id: null,
          task_id: null,
          created_by: userId,
          created_at: ctx.now,
        })
        .execute();

      createdByItem.set(entry.actionItemId, { todoId: row.id, revision: row.revision });
    }

    const todos = deduped.map((entry) => {
      const found = existingByItem.get(entry.actionItemId);
      if (found) {
        return { actionItemId: entry.actionItemId, todoId: found.todoId, revision: found.revision, created: false };
      }
      const created = createdByItem.get(entry.actionItemId)!;
      return { actionItemId: entry.actionItemId, todoId: created.todoId, revision: created.revision, created: true };
    });

    // ADR-0037 section 3: a private to-do's audit row never carries text or names which record it links to.
    ctx.audit({
      createdCount: toCreate.length,
      existingCount: deduped.length - toCreate.length,
      todoIds: todos.map((t) => t.todoId),
      target: 'private' as const,
    });
    return { todos };
  },
});

// Returns the caller's own saved meeting summary note id/SOP metadata and personal to-do/timebox metadata for a meeting (#6750, #8659).
// Non-sensitive: returns UUIDs, revision, status/SOP enums, schedule slots, and review date only (no titles/details), scoped strictly to the caller's own notes/to-dos under RLS (ADR-0037).
export const meetingHandoffState = defineQuery({
  name: 'notes.meeting_handoff.state',
  input: zNoteMeetingHandoffStateInput,
  access: READERS,
  handler: async (ctx, input): Promise<NoteMeetingHandoffState> => {
    const userId = userOf(ctx.actor);
    const [noteRow, todoRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_notes.note')
        .select(['id', 'revision', 'doc_kind', 'sop_status', 'review_due_on'])
        .where('org_id', '=', ctx.orgId)
        .where('author_user_id', '=', userId)
        .where('source_meeting_id', '=', input.meetingId)
        .where('source_kind', '=', 'summary')
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([
          'id',
          'source_action_item_id',
          'revision',
          'status',
          'due_on',
          'due_at',
          'duration_minutes',
          'time_zone',
          'calendar_event_id',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('source_meeting_id', '=', input.meetingId)
        .where('source_action_item_id', 'is not', null)
        .where('deleted_at', 'is', null)
        .execute(),
    ]);
    const summaryNoteDocKind = noteRow ? (noteRow.doc_kind === 'sop' ? 'sop' : 'note') : null;
    const summaryNoteSopStatus =
      summaryNoteDocKind === 'sop' &&
      (noteRow?.sop_status === 'draft' || noteRow?.sop_status === 'active' || noteRow?.sop_status === 'archived')
        ? noteRow.sop_status
        : null;
    const summaryNoteReviewDueOn = summaryNoteDocKind === 'sop' ? (noteRow?.review_due_on ?? null) : null;
    return zNoteMeetingHandoffState.parse({
      summaryNoteId: noteRow?.id ?? null,
      summaryNoteRevision: noteRow?.revision ?? null,
      summaryNoteDocKind,
      summaryNoteSopStatus,
      summaryNoteReviewDueOn,
      actionItemTodos: todoRows
        .filter((r): r is typeof r & { source_action_item_id: string } => r.source_action_item_id !== null)
        .map((r) => {
          const dueAt = r.due_at === null ? null : new Date(r.due_at);
          return {
            actionItemId: r.source_action_item_id,
            todoId: r.id,
            revision: r.revision,
            status: r.status,
            dueOn: r.due_on,
            dueTime: dueAt ? todoLocalTime(dueAt, r.time_zone) : null,
            durationMinutes: r.duration_minutes ?? null,
            timeZone: r.time_zone,
            calendarEventId: r.calendar_event_id ?? null,
          };
        }),
    });
  },
});

// Batch-loads the caller's own personal to-do/timebox metadata for a page of action item IDs (#8912).
// Non-sensitive: returns UUIDs, revision, status, and schedule slots only (no titles/details), scoped strictly
// to the caller's own to-dos under RLS (ADR-0037). Called internally via ctx.query from meetings.action_item.open_list.
export const meetingHandoffActionItemTodos = defineQuery({
  name: 'notes.meeting_handoff.action_item_todos',
  input: z.strictObject({ actionItemIds: z.array(zId).max(OPEN_ACTIONS_PAGE_MAX) }),
  access: READERS,
  handler: async (ctx, input): Promise<NoteMeetingHandoffActionItemTodo[]> => {
    const userId = userOf(ctx.actor);
    if (input.actionItemIds.length === 0) return [];
    const todoRows = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select([
        'id',
        'source_action_item_id',
        'revision',
        'status',
        'due_on',
        'due_at',
        'duration_minutes',
        'time_zone',
        'calendar_event_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('source_action_item_id', 'is not', null)
      .where(sql<boolean>`source_action_item_id = ANY(${sql.val(input.actionItemIds)}::uuid[])`)
      .where('deleted_at', 'is', null)
      .execute();
    return todoRows
      .filter((r): r is typeof r & { source_action_item_id: string } => r.source_action_item_id !== null)
      .map((r) => {
        const dueAt = r.due_at === null ? null : new Date(r.due_at);
        return zNoteMeetingHandoffActionItemTodo.parse({
          actionItemId: r.source_action_item_id,
          todoId: r.id,
          revision: r.revision,
          status: r.status,
          dueOn: r.due_on,
          dueTime: dueAt ? todoLocalTime(dueAt, r.time_zone) : null,
          durationMinutes: r.duration_minutes ?? null,
          timeZone: r.time_zone,
          calendarEventId: r.calendar_event_id ?? null,
        });
      });
  },
});

async function touchTodo(ctx: CommandContext, todoId: string): Promise<void> {
  await ctx.trx
    .updateTable('ludy_notes.todo')
    // Always advance by at least 1 ms (matching JS millisecond comparisons in todoReopen) even if ctx.now trails updated_at.
    .set({ updated_at: sql<Date>`GREATEST(updated_at + interval '1 millisecond', ${ctx.now})` })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', todoId)
    .execute();
}

export const todoLinkAdd = defineCommand({
  name: 'notes.todo.link_add',
  input: zTodoLinkAdd,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<{ todoId: string; linkId: string }> => {
    const userId = userOf(ctx.actor);
    const row = await load(ctx, input.todoId, true);
    assertNotInTrash(row);
    const linkId = await insertRecordLink(ctx, { kind: 'todo', id: row.id }, userId, input.targetType, input.targetId);
    await touchTodo(ctx, row.id);
    // ADR-0037 §3: a private to-do's audit row never names which record it links to.
    ctx.audit({ todoId: row.id, linkId, target: 'private' as const });
    return { todoId: row.id, linkId };
  },
});

export const todoLinkRemove = defineCommand({
  name: 'notes.todo.link_remove',
  input: zTodoLinkRemove,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<{ todoId: string; linkId: string }> => {
    userOf(ctx.actor);
    const link = await ctx.trx
      .selectFrom('ludy_notes.link')
      .select(['todo_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.linkId)
      .executeTakeFirst();
    if (!link || link.todo_id === null) throw new DomainError('NOTE_LINK_NOT_FOUND', 404, 'Không tìm thấy liên kết này');
    await load(ctx, link.todo_id, true);
    await ctx.trx.deleteFrom('ludy_notes.link').where('org_id', '=', ctx.orgId).where('id', '=', input.linkId).execute();
    await touchTodo(ctx, link.todo_id);
    ctx.audit({ todoId: link.todo_id, linkId: input.linkId, target: 'private' as const });
    return { todoId: link.todo_id, linkId: input.linkId };
  },
});

interface TodoFilterInput {
  listId?: string | undefined;
  tag?: string | undefined;
  priority?: TodoPriority | undefined;
}

function applyTodoFilters<Q extends { where: (...args: any[]) => Q }>(query: Q, input: TodoFilterInput): Q {
  let q = query;
  if (input.listId === 'inbox') q = q.where('list_id', 'is', null);
  else if (input.listId !== undefined) q = q.where('list_id', '=', input.listId);
  if (input.tag !== undefined) q = q.where(sql<boolean>`tags @> ARRAY[${input.tag}]::text[]`);
  if (input.priority !== undefined) q = q.where('priority', '=', input.priority);
  return q;
}

export const todoList = defineQuery({
  name: 'notes.todo.list',
  input: zTodoList,
  access: READERS,
  handler: async (ctx, input): Promise<TodoSummary[]> => {
    userOf(ctx.actor);
    let q = applyTodoFilters(ctx.trx.selectFrom('ludy_notes.todo').select(SUMMARY).where('org_id', '=', ctx.orgId), input);
    // Words typed without Vietnamese marks find them ("hoa don" finds "hóa đơn"), each as a prefix.
    if (input.q !== undefined) q = q.where(sql<boolean>`search @@ ludy_kernel.search_query(${input.q})`);
    if (input.view === 'trash') q = q.where('deleted_at', 'is not', null).orderBy('deleted_at', 'desc');
    else {
      q = q.where('deleted_at', 'is', null);
      if (input.view === 'open') {
        q = q.where('status', '=', 'open');
        if (input.sort === 'priority') q = q.orderBy('priority', 'asc');
        q = q.orderBy('sort_key');
      } else {
        q = q.where('status', '<>', 'open').orderBy(sql`coalesce(done_at, updated_at)`, 'desc');
      }
    }
    const rows = await q.orderBy('id').limit(input.limit).execute();
    const sourceNotes = await loadSourceNotes(ctx, rows);
    const now = new Date();
    return rows.map((r) => summary(r, now, sourceNotes));
  },
});

export const todoGet = defineQuery({
  name: 'notes.todo.get',
  input: zTodoRef,
  access: READERS,
  handler: async (ctx, input): Promise<Todo> => {
    userOf(ctx.actor);
    const row = await load(ctx, input.todoId, false);
    const [links, sourceNotes] = await Promise.all([loadEnrichedLinks(ctx, { kind: 'todo', id: row.id }), loadSourceNotes(ctx, [row])]);
    return { ...summary(row, new Date(), sourceNotes), details: row.details ?? '', checklist: steps(row.checklist).map((s) => ({ text: s.text, done: s.done })), links };
  },
});

// The open statuses of a kernel task (ADR-0029): what My work lists. kernel.task.list answers at most this many tasks
// (TASK_LIST_LIMIT in @ludy/kernel), the newest first.
const KERNEL_TASK_LIST_LIMIT = 200;
const OPEN_TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review'] as const;
// The most open to-dos My work shows, as the app's list.
const MY_WORK_LIMIT = 500;

interface KernelTask {
  id: string;
  title: string;
  status: string;
  assigneePositionId: string | null;
  due: string | null;
  checklist?: readonly TaskChecklistStep[];
  tainted: boolean;
}

// "Việc của tôi" (notes.md §3.10, step N5): my open to-dos in my own order, and the open tasks of the positions I hold
// (an owner's also the tasks given to the owners), read through the kernel's own task query so its rules apply. The
// tasks are grouped by their due day in the member's time zone, soonest first.
export const myWork = defineQuery({
  name: 'notes.my_work',
  input: zMyWorkInput,
  access: READERS,
  handler: async (ctx, input): Promise<MyWork> => {
    const userId = userOf(ctx.actor);
    let todoQ = applyTodoFilters(
      ctx.trx.selectFrom('ludy_notes.todo').select(SUMMARY).where('org_id', '=', ctx.orgId).where('deleted_at', 'is', null).where('status', '=', 'open'),
      input,
    );
    if (input.sort === 'priority') todoQ = todoQ.orderBy('priority', 'asc');
    const [rows, found, memberCountRow, ownSeatRow] = await Promise.all([
      todoQ.orderBy('sort_key').orderBy('id').limit(MY_WORK_LIMIT).execute(),
      ctx.query<{ tasks: KernelTask[] }>('kernel.task.list', { mine: true, status: [...OPEN_TASK_STATUSES] }),
      ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      ctx.trx
        .selectFrom('ludy_kernel.position')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('holder_user_id', '=', userId)
        .where('status', '<>', 'archived')
        .limit(1)
        .executeTakeFirst(),
    ]);
    const now = new Date();
    const listed = found.status === 'ok' ? found.value.tasks : [];
    const projectLookup = await ctx.query<ProjectTaskProjectEntry[]>('projects.task_projects', {
      taskIds: listed.slice(0, PROJECT_TASK_MAP_LIMIT).map((t) => t.id),
    });
    const projectsAvailable = projectLookup.status === 'ok';
    const projectByTask = new Map(projectLookup.status === 'ok' ? projectLookup.value.map((entry) => [entry.taskId, entry.project]) : []);
    const allTasks: MyWorkTask[] = listed
      .map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        positionId: t.assigneePositionId,
        due: t.due,
        tainted: t.tainted,
        ...(t.checklist !== undefined ? { steps: countTaskChecklistSteps(t.checklist) } : {}),
        project: projectByTask.get(t.id) ?? null,
        ...taskStanding(t.due === null ? null : new Date(t.due), input.timeZone, now),
      }))
      .sort((a, b) => (a.due === b.due ? 0 : a.due === null ? 1 : b.due === null ? -1 : a.due < b.due ? -1 : 1));
    const filteredTasks =
      input.projectId === undefined
        ? allTasks
        : input.projectId === 'none'
          ? allTasks.filter((t) => t.project === null)
          : allTasks.filter((t) => t.project?.id === input.projectId);
    const sourceNotes = input.projectId === undefined ? await loadSourceNotes(ctx, rows) : undefined;
    const todos = input.projectId === undefined ? rows.map((r) => summary(r, now, sourceNotes)) : [];
    const isTeamOrg = Number(memberCountRow.n) > 1;
    const noSeatHint = isTeamOrg && ownSeatRow === undefined && ctx.role !== 'owner' && ctx.role !== 'viewer';
    // A full page from the kernel says the screen may miss older tasks.
    return {
      todos,
      tasks: filteredTasks,
      tasksTruncated: listed.length >= KERNEL_TASK_LIST_LIMIT,
      projectsAvailable,
      noSeatHint,
    };
  },
});

// How many to-dos each member has, for an owner or admin before removing one (ADR-0037 §4): a count from
// ludy_notes.todo_counts(), which checks the caller's role itself, never the text.
export const todoCounts = defineQuery({
  name: 'notes.todo.counts',
  input: z.strictObject({}),
  access: MANAGERS,
  handler: async (ctx): Promise<TodoCount[]> => {
    const { rows } = await sql<{ owner_user_id: string; todos: string }>`SELECT owner_user_id, todos FROM ludy_notes.todo_counts()`.execute(ctx.trx);
    return rows.map((r) => ({ userId: r.owner_user_id, todos: Number(r.todos) }));
  },
});

// Personal to-do lists and inline sections (#3558, ADR-0037): strictly private to each owner.
export const todoListList = defineQuery({
  name: 'notes.todo_list.list',
  input: z.strictObject({}),
  access: READERS,
  handler: async (ctx): Promise<TodoListsResponse> => {
    userOf(ctx.actor);
    const [listRows, countRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_notes.todo_list')
        .select(['id', 'name', 'color', 'sections', 'sort_key', 'revision', 'created_at', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('deleted_at', 'is', null)
        .orderBy('sort_key')
        .orderBy('id')
        .execute(),
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select((eb) => ['list_id', eb.fn.countAll<string>().as('n')])
        .where('org_id', '=', ctx.orgId)
        .where('deleted_at', 'is', null)
        .where('status', '=', 'open')
        .groupBy('list_id')
        .execute(),
    ]);
    let inboxCount = 0;
    const listCounts = new Map<string, number>();
    for (const c of countRows) {
      const n = Number(c.n);
      if (c.list_id === null) inboxCount = n;
      else listCounts.set(c.list_id, n);
    }
    const lists: TodoListSummary[] = listRows.map((r) => ({
      id: r.id,
      name: r.name,
      color: listColorOf(r.color),
      sections: parseSections(r.sections),
      sortKey: r.sort_key,
      openCount: listCounts.get(r.id) ?? 0,
      revision: r.revision,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
    return { lists, inboxCount };
  },
});

export const todoListCreate = defineCommand({
  name: 'notes.todo_list.create',
  input: zTodoListCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoListWritten> => {
    const userId = userOf(ctx.actor);
    await lockTodoListOrder(ctx, userId);
    const existing = await ctx.trx
      .selectFrom('ludy_notes.todo_list')
      .select(['id', 'sort_key'])
      .where('org_id', '=', ctx.orgId)
      .where('deleted_at', 'is', null)
      .orderBy('sort_key')
      .orderBy('id')
      .execute();
    if (existing.length >= TODO_LISTS_MAX) throw listLimitReached();
    let sortKey = keyBetween(existing.at(-1)?.sort_key ?? null, null);
    if (sortKey.length > REBALANCE_AT) {
      const fresh = spreadKeys(existing.length + 1);
      const ids = existing.map((r) => r.id);
      if (ids.length > 0) {
        const keys = fresh.slice(0, ids.length);
        await lockTodoListsInOrder(ctx, ids);
        await sql`UPDATE ludy_notes.todo_list AS l SET sort_key = v.key
          FROM unnest(${ids}::uuid[], ${keys}::text[]) AS v(id, key)
          WHERE l.org_id = ${ctx.orgId}::uuid AND l.id = v.id`.execute(ctx.trx);
      }
      sortKey = fresh[existing.length] as string;
    }
    const sections = normalizeSections(input.sections);
    const row = await ctx.trx
      .insertInto('ludy_notes.todo_list')
      .values({
        org_id: ctx.orgId,
        owner_user_id: userId,
        name: input.name,
        color: input.color,
        sections: JSON.stringify(sections),
        sort_key: sortKey,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      todoListId: row.id,
      name: auditValue(TODO_LIST, 'name', input.name),
      sections: auditValue(TODO_LIST, 'sections', sections.length > 0 ? sections : null),
      color: input.color,
      sectionCount: sections.length,
    });
    return listWritten(row);
  },
});

export const todoListUpdate = defineCommand({
  name: 'notes.todo_list.update',
  input: zTodoListUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: listTarget,
  handler: async (ctx, input): Promise<TodoListWritten> => {
    userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_notes.todo_list')
      .select(['id', 'name', 'color', 'sections', 'revision', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .forUpdate()
      .executeTakeFirst();
    if (!before || before.deleted_at !== null) throw listNotFound();
    if (before.revision !== input.revision) throw listRevisionConflict(before.revision);
    const prevSections = parseSections(before.sections);
    const nextSections = normalizeSections(input.sections);
    const nextIds = new Set(nextSections.map((s) => s.id));
    const removedIds = prevSections.map((s) => s.id).filter((id) => !nextIds.has(id));
    if (removedIds.length > 0) {
      // Lock matching rows in canonical id ASC order before updating so multi-row updates never deadlock against series operations.
      const affected = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('list_id', '=', input.listId)
        .where('section_id', 'in', removedIds)
        .orderBy('id')
        .forUpdate()
        .execute();
      if (affected.length > 0) {
        await ctx.trx
          .updateTable('ludy_notes.todo')
          .set({ section_id: null, revision: sql`revision + 1`, updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where(
            'id',
            'in',
            affected.map((r) => r.id),
          )
          .execute();
      }
    }
    const sectionsChanged = JSON.stringify(prevSections) !== JSON.stringify(nextSections);
    const changed = [
      ...(before.name !== input.name ? ['name'] : []),
      ...(before.color !== input.color ? ['color'] : []),
      ...(sectionsChanged ? ['sections'] : []),
    ];
    const row = await ctx.trx
      .updateTable('ludy_notes.todo_list')
      .set({
        name: input.name,
        color: input.color,
        sections: JSON.stringify(nextSections),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({
      todoListId: row.id,
      revision: row.revision,
      changed,
      sectionCount: nextSections.length,
      removedSectionCount: removedIds.length,
    });
    return listWritten(row);
  },
});

export const todoListDelete = defineCommand({
  name: 'notes.todo_list.delete',
  input: zTodoListRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: listTarget,
  handler: async (ctx, input): Promise<TodoListWritten> => {
    userOf(ctx.actor);
    const before = await ctx.trx
      .selectFrom('ludy_notes.todo_list')
      .select(['id', 'revision', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .forUpdate()
      .executeTakeFirst();
    if (!before || before.deleted_at !== null) throw listNotFound();
    // Move all to-dos of this list back to Inbox before soft-deleting the list, bumping revision so open editors stay in sync.
    // Lock matching to-do rows in canonical id ASC order first so multi-row updates never deadlock against series operations.
    const affected = await ctx.trx
      .selectFrom('ludy_notes.todo')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('list_id', '=', input.listId)
      .orderBy('id')
      .forUpdate()
      .execute();
    if (affected.length > 0) {
      await ctx.trx
        .updateTable('ludy_notes.todo')
        .set({ list_id: null, section_id: null, revision: sql`revision + 1`, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where(
          'id',
          'in',
          affected.map((r) => r.id),
        )
        .execute();
    }
    const row = await ctx.trx
      .updateTable('ludy_notes.todo_list')
      .set({
        deleted_at: ctx.now,
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.listId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();
    ctx.audit({ todoListId: row.id, revision: row.revision, changed: ['deletedAt'] });
    return listWritten(row);
  },
});

// Schedules or moves a personal to-do into a timed calendar block (kind = 'todo', title = NULL per ADR-0037).
export const todoTimeblock = defineCommand({
  name: 'notes.todo.timeblock',
  input: zTodoTimeblock,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoTimeblocked> => {
    const userId = userOf(ctx.actor);
    // Lock DAG: ludy_notes.todo FOR UPDATE -> ludy_kernel.calendar_event.
    const before = await load(ctx, input.todoId, true);
    assertNotInTrash(before);
    if (input.revision !== undefined && before.revision !== input.revision) throw revisionConflict(before.revision);
    if (before.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Chỉ xếp khung giờ được việc chưa xong');

    const startsAt = todoDueInstant(input.dueOn, input.dueTime, input.timeZone);
    const endsAt = new Date(startsAt.getTime() + input.durationMinutes * 60_000);

    let calendarEventId: string | null = null;
    if (before.calendar_event_id !== null) {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.calendar_event')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', before.calendar_event_id)
        .where('user_id', '=', userId)
        .where('kind', '=', 'todo')
        .forUpdate()
        .executeTakeFirst();
      if (existing && existing.status === 'active') {
        await ctx.trx
          .updateTable('ludy_kernel.calendar_event')
          .set({ starts_at: startsAt, ends_at: endsAt, time_zone: input.timeZone, title: null })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        calendarEventId = existing.id;
      }
    }
    if (calendarEventId === null) {
      const inserted = await ctx.trx
        .insertInto('ludy_kernel.calendar_event')
        .values({
          org_id: ctx.orgId,
          user_id: userId,
          starts_at: startsAt,
          ends_at: endsAt,
          time_zone: input.timeZone,
          title: null,
          kind: 'todo',
          created_by: userId,
          created_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      calendarEventId = inserted.id;
    }

    const beforeDueAt = before.due_at === null ? null : new Date(before.due_at).getTime();
    const dueMoved = before.due_on !== input.dueOn || beforeDueAt !== startsAt.getTime() || before.time_zone !== input.timeZone;
    const beforeRemind = before.remind_at === null ? null : new Date(before.remind_at);
    const wasAuto =
      beforeRemind === null
        ? before.due_on === null
        : beforeRemind.getTime() === todoAutoReminder({ dueOn: before.due_on, dueAt: beforeDueAt === null ? null : new Date(beforeDueAt), timeZone: before.time_zone })?.getTime();
    const remind = dueMoved && wasAuto ? remindAt('auto', { due_on: input.dueOn, due_at: startsAt, time_zone: input.timeZone }, ctx.now) : null;
    const remindChanged = remind !== null && (beforeRemind?.getTime() ?? null) !== (remind.at?.getTime() ?? null);

    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      .set({
        due_on: input.dueOn,
        due_at: startsAt,
        time_zone: input.timeZone,
        duration_minutes: input.durationMinutes,
        calendar_event_id: calendarEventId,
        ...(remind !== null && remindChanged ? { remind_at: remind.at, reminded_at: remind.passed ? ctx.now : null } : {}),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      dueOn: input.dueOn,
      dueTime: input.dueTime,
      durationMinutes: input.durationMinutes,
      calendarEventId,
      timeZone: input.timeZone,
    });
    return { ...written(row), calendarEventId, durationMinutes: input.durationMinutes };
  },
});

// Removes a personal to-do's calendar timeblock and cancels the linked kind = 'todo' calendar_event.
export const todoUntimeblock = defineCommand({
  name: 'notes.todo.untimeblock',
  input: zTodoUntimeblock,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target,
  handler: async (ctx, input): Promise<TodoUntimeblocked> => {
    const userId = userOf(ctx.actor);
    const before = await load(ctx, input.todoId, true);
    assertNotInTrash(before);
    if (input.revision !== undefined && before.revision !== input.revision) throw revisionConflict(before.revision);
    if (before.status !== 'open') throw new DomainError('TODO_NOT_CHANGEABLE', 409, 'Chỉ bỏ khung giờ được việc chưa xong');

    if (before.calendar_event_id === null && before.duration_minutes === null) {
      return { ...written(before), clearedDueTime: false };
    }
    const clearedDueTime = input.clearDueTime && before.due_at !== null;

    if (before.calendar_event_id !== null) {
      await cancelTodoCalendarEvent(ctx, userId, before.calendar_event_id);
    }

    const beforeDueAt = before.due_at === null ? null : new Date(before.due_at).getTime();
    const beforeRemind = before.remind_at === null ? null : new Date(before.remind_at);
    const wasAuto =
      beforeRemind === null
        ? before.due_on === null
        : beforeRemind.getTime() === todoAutoReminder({ dueOn: before.due_on, dueAt: beforeDueAt === null ? null : new Date(beforeDueAt), timeZone: before.time_zone })?.getTime();
    const remind = clearedDueTime && wasAuto ? remindAt('auto', { due_on: before.due_on, due_at: null, time_zone: before.time_zone }, ctx.now) : null;
    const remindChanged = remind !== null && (beforeRemind?.getTime() ?? null) !== (remind.at?.getTime() ?? null);

    const row = await ctx.trx
      .updateTable('ludy_notes.todo')
      .set({
        calendar_event_id: null,
        duration_minutes: null,
        ...(clearedDueTime ? { due_at: null } : {}),
        ...(remind !== null && remindChanged ? { remind_at: remind.at, reminded_at: remind.passed ? ctx.now : null } : {}),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.todoId)
      .returning(['id', 'revision'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      todoId: row.id,
      revision: row.revision,
      ...(before.calendar_event_id !== null ? { calendarEventId: before.calendar_event_id } : {}),
      clearedDueTime,
    });
    return { ...written(row), clearedDueTime };
  },
});

// Atomically timeblocks up to 20 existing personal to-dos and/or creates up to 10 private focus to-do blocks
// linked to caller-visible team tasks (#9782, Epic #9780). Strictly follows the Lock DAG:
// todo_sort_order (when inserting focus blocks) -> lockTodosInOrder (ludy_notes.todo FOR UPDATE ORDER BY id) ->
// ludy_kernel.calendar_event FOR UPDATE ORDER BY id (kind = 'todo', title = NULL per ADR-0037).
export const todoTimeblockBatch = defineCommand({
  name: 'notes.todo.timeblock_batch',
  input: zTodoTimeblockBatch,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoTimeblockBatchResult> => {
    const userId = userOf(ctx.actor);
    const applied: TodoTimeblockBatchAppliedItem[] = [];
    const createdFocusTodos: TodoTimeblockBatchCreatedFocusTodo[] = [];
    const skipped: TodoTimeblockBatchSkippedItem[] = [];
    const auditedTodoIds: string[] = [];
    const auditedCalendarEventIds: string[] = [];

    // Verify caller RLS visibility on ludy_kernel.task before acquiring any locks (no existence oracle).
    const validTaskBlocks: typeof input.taskFocusBlocks = [];
    if (input.taskFocusBlocks.length > 0) {
      const uniqueTaskIds = [...new Set(input.taskFocusBlocks.map((b) => b.taskId.toLowerCase()))];
      const visibleTasks = await ctx.trx
        .selectFrom('ludy_kernel.task')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', uniqueTaskIds)
        .execute();
      const visibleTaskIds = new Set(visibleTasks.map((t) => t.id.toLowerCase()));
      for (const block of input.taskFocusBlocks) {
        if (!visibleTaskIds.has(block.taskId.toLowerCase())) {
          skipped.push({ id: block.taskId, code: 'TASK_NOT_FOUND' });
        } else {
          validTaskBlocks.push(block);
        }
      }
    }

    // Acquire todo_sort_order and allocate sort keys BEFORE locking item rows FOR UPDATE so any rebalance
    // inside placeFrontBatch acquires ludy_notes.todo FOR UPDATE in canonical id ASC order without inversion.
    let sortKeys: string[] = [];
    if (validTaskBlocks.length > 0) {
      await lockTodoSortOrder(ctx, userId);
      sortKeys = await placeFrontBatch(ctx, validTaskBlocks.length);
    }

    if (input.items.length > 0) {
      const sortedTodoIds = [...new Set(input.items.map((item) => item.todoId.toLowerCase()))].sort();
      await lockTodosInOrder(ctx, sortedTodoIds);
      const rows = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([
          'id',
          'status',
          'due_on',
          'due_at',
          'time_zone',
          'duration_minutes',
          'calendar_event_id',
          'task_id',
          'remind_at',
          'revision',
          'deleted_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', sortedTodoIds)
        .orderBy('id')
        .execute();
      const rowById = new Map(rows.map((r) => [r.id.toLowerCase(), r]));

      const eligible: Array<{ item: (typeof input.items)[number]; before: (typeof rows)[number] }> = [];
      for (const item of input.items) {
        const before = rowById.get(item.todoId.toLowerCase());
        if (!before) {
          skipped.push({ id: item.todoId, code: 'NOT_FOUND' });
          continue;
        }
        if (before.deleted_at !== null) {
          skipped.push({ id: item.todoId, code: 'IN_TRASH' });
          continue;
        }
        if (before.status !== 'open') {
          skipped.push({ id: item.todoId, code: 'NOT_OPEN' });
          continue;
        }
        if (item.revision !== undefined && before.revision !== item.revision) {
          skipped.push({ id: item.todoId, code: 'REVISION_CONFLICT' });
          continue;
        }
        eligible.push({ item, before });
      }

      // Verify any existing linked task_id on eligible open focus to-dos is still caller-visible so
      // todo_update RLS WITH CHECK never aborts the whole batch if project/LE access was revoked.
      const linkedTaskIds = [
        ...new Set(
          eligible
            .map((e) => e.before.task_id)
            .filter((id): id is string => id !== null)
            .map((id) => id.toLowerCase()),
        ),
      ];
      const readableLinkedTaskIds = new Set<string>();
      if (linkedTaskIds.length > 0) {
        const readableTasks = await ctx.trx
          .selectFrom('ludy_kernel.task')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', linkedTaskIds)
          .execute();
        for (const t of readableTasks) readableLinkedTaskIds.add(t.id.toLowerCase());
      }

      // Lock existing kind = 'todo' calendar events in canonical id ASC order after ludy_notes.todo FOR UPDATE.
      const existingEventIds = [
        ...new Set(
          eligible
            .map((e) => e.before.calendar_event_id)
            .filter((id): id is string => id !== null)
            .map((id) => id.toLowerCase()),
        ),
      ].sort();
      const activeEventById = new Map<string, string>();
      if (existingEventIds.length > 0) {
        const lockedEvents = await ctx.trx
          .selectFrom('ludy_kernel.calendar_event')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', existingEventIds)
          .where('user_id', '=', userId)
          .where('kind', '=', 'todo')
          .orderBy('id')
          .forUpdate()
          .execute();
        for (const ev of lockedEvents) {
          if (ev.status === 'active') {
            activeEventById.set(ev.id.toLowerCase(), ev.id);
          }
        }
      }

      for (const { item, before } of eligible) {
        const startsAt = todoDueInstant(item.dueOn, item.dueTime, item.timeZone);
        const endsAt = new Date(startsAt.getTime() + item.durationMinutes * 60_000);

        let calendarEventId: string | null = null;
        const existingKey = before.calendar_event_id?.toLowerCase();
        if (existingKey !== undefined && activeEventById.has(existingKey)) {
          const reusedId = activeEventById.get(existingKey)!;
          activeEventById.delete(existingKey);
          await ctx.trx
            .updateTable('ludy_kernel.calendar_event')
            .set({ starts_at: startsAt, ends_at: endsAt, time_zone: item.timeZone, title: null })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', reusedId)
            .execute();
          calendarEventId = reusedId;
        }
        if (calendarEventId === null) {
          const inserted = await ctx.trx
            .insertInto('ludy_kernel.calendar_event')
            .values({
              org_id: ctx.orgId,
              user_id: userId,
              starts_at: startsAt,
              ends_at: endsAt,
              time_zone: item.timeZone,
              title: null,
              kind: 'todo',
              created_by: userId,
              created_at: ctx.now,
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          calendarEventId = inserted.id;
        }

        const beforeDueAt = before.due_at === null ? null : new Date(before.due_at).getTime();
        const dueMoved = before.due_on !== item.dueOn || beforeDueAt !== startsAt.getTime() || before.time_zone !== item.timeZone;
        const beforeRemind = before.remind_at === null ? null : new Date(before.remind_at);
        const wasAuto =
          beforeRemind === null
            ? before.due_on === null
            : beforeRemind.getTime() ===
              todoAutoReminder({
                dueOn: before.due_on,
                dueAt: beforeDueAt === null ? null : new Date(beforeDueAt),
                timeZone: before.time_zone,
              })?.getTime();
        const remind = dueMoved && wasAuto ? remindAt('auto', { due_on: item.dueOn, due_at: startsAt, time_zone: item.timeZone }, ctx.now) : null;
        const remindChanged = remind !== null && (beforeRemind?.getTime() ?? null) !== (remind.at?.getTime() ?? null);

        const clearStaleTaskLink =
          before.task_id !== null && !readableLinkedTaskIds.has(before.task_id.toLowerCase());

        const row = await ctx.trx
          .updateTable('ludy_notes.todo')
          .set({
            due_on: item.dueOn,
            due_at: startsAt,
            time_zone: item.timeZone,
            duration_minutes: item.durationMinutes,
            calendar_event_id: calendarEventId,
            ...(clearStaleTaskLink ? { task_id: null } : {}),
            ...(remind !== null && remindChanged ? { remind_at: remind.at, reminded_at: remind.passed ? ctx.now : null } : {}),
            revision: before.revision + 1,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', before.id)
          .returning(['id', 'revision'])
          .executeTakeFirstOrThrow();

        applied.push({
          todoId: row.id,
          revision: row.revision,
          calendarEventId,
          dueOn: item.dueOn,
          dueTime: item.dueTime,
          durationMinutes: item.durationMinutes,
          timeZone: item.timeZone,
        });
        auditedTodoIds.push(row.id);
        auditedCalendarEventIds.push(calendarEventId);
      }
    }

    for (let i = 0; i < validTaskBlocks.length; i += 1) {
      const block = validTaskBlocks[i]!;
      const startsAt = todoDueInstant(block.dueOn, block.dueTime, block.timeZone);
      const endsAt = new Date(startsAt.getTime() + block.durationMinutes * 60_000);
      await sql`SAVEPOINT task_focus_block`.execute(ctx.trx);
      try {
        const insertedEvent = await ctx.trx
          .insertInto('ludy_kernel.calendar_event')
          .values({
            org_id: ctx.orgId,
            user_id: userId,
            starts_at: startsAt,
            ends_at: endsAt,
            time_zone: block.timeZone,
            title: null,
            kind: 'todo',
            created_by: userId,
            created_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        const when = { due_on: block.dueOn, due_at: startsAt, time_zone: block.timeZone };
        const remind = remindAt('auto', when, ctx.now);
        const insertedTodo = await ctx.trx
          .insertInto('ludy_notes.todo')
          .values({
            org_id: ctx.orgId,
            owner_user_id: userId,
            title: block.title,
            details: null,
            checklist: checklistOf([]),
            priority: 4,
            tags: [],
            list_id: null,
            section_id: null,
            ...when,
            duration_minutes: block.durationMinutes,
            calendar_event_id: insertedEvent.id,
            remind_at: remind.at,
            reminded_at: remind.passed ? ctx.now : null,
            sort_key: sortKeys[i]!,
            source_note_id: null,
            task_id: block.taskId,
            recurrence: null,
            tainted: false,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning(['id', 'revision'])
          .executeTakeFirstOrThrow();

        await sql`RELEASE SAVEPOINT task_focus_block`.execute(ctx.trx);
        createdFocusTodos.push({
          todoId: insertedTodo.id,
          taskId: block.taskId,
          revision: insertedTodo.revision,
          calendarEventId: insertedEvent.id,
          dueOn: block.dueOn,
          dueTime: block.dueTime,
          durationMinutes: block.durationMinutes,
          timeZone: block.timeZone,
        });
        auditedTodoIds.push(insertedTodo.id);
        auditedCalendarEventIds.push(insertedEvent.id);
      } catch (error: unknown) {
        await sql`ROLLBACK TO SAVEPOINT task_focus_block`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT task_focus_block`.execute(ctx.trx);
        const pgErr = error as { code?: string } | null | undefined;
        if (pgErr?.code === '42501' || pgErr?.code === '23503') {
          skipped.push({ id: block.taskId, code: 'TASK_NOT_FOUND' });
          continue;
        }
        throw error;
      }
    }

    // ADR-0037 section 3: counts and IDs only, never PII text or linked team task IDs.
    ctx.audit({
      appliedCount: applied.length,
      createdFocusCount: createdFocusTodos.length,
      skippedCount: skipped.length,
      todoIds: auditedTodoIds,
      calendarEventIds: auditedCalendarEventIds,
      ...(skipped.length > 0 ? { skippedCodes: skipped.map((s) => s.code) } : {}),
      ...(createdFocusTodos.length > 0 ? { target: 'private' as const } : {}),
    });

    return { applied, createdFocusTodos, skipped };
  },
});

export const todoCommands = [
  todoCreate,
  todoQuickCapture,
  todoFromMeetingActionItem,
  todoUpdate,
  todoComplete,
  todoReopen,
  todoReorder,
  todoReschedule,
  todoTimeblock,
  todoTimeblockBatch,
  todoUntimeblock,
  todoDelete,
  todoRestore,
  todoHandOver,
  todoLinkAdd,
  todoLinkRemove,
];
export const todoQueries = [todoList, todoGet, todoCounts];
export const meetingHandoffQueries = [meetingHandoffState, meetingHandoffActionItemTodos];
export const todoListCommands = [todoListCreate, todoListUpdate, todoListDelete];
export const todoListQueries = [todoListList];
// My work reads to-dos and the kernel's tasks, so it is the module's, not the to-do list's.
export const myWorkQueries = [myWork];
