// SPDX-License-Identifier: AGPL-3.0-only
// Notes N8 (#1677, ADR-0037, ADR-0049): status check and explicit human acceptance commands for AI summary and suggested to-dos.
import { sql, type Expression, type SqlBool } from 'kysely';
import { z } from 'zod';
import { busyOf, workingHoursOf } from '@ludy/kernel';
import type { MemberRole } from '@ludy/db';
import {
  DEFAULT_TIME_ZONE,
  DEFAULT_WORKING_HOURS,
  MY_WORK_WEEK_CAPACITY_MAX_DAYS,
  NOTE_BODY_MAX,
  NOTE_KNOWLEDGE_QA_EXCERPT_MAX,
  NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX,
  NOTE_WIKI_SOP_AUDIT_EXCERPT_MAX,
  NOTE_WIKI_SOP_AUDIT_PACKS_MAX,
  NOTE_WIKI_SOP_AUDIT_PAGES_MAX,
  PROJECT_TASK_MAP_LIMIT,
  SOP_ONBOARDING_PACK_ITEMS_MAX,
  TODO_DURATION_MAX,
  TODO_DURATION_MIN,
  TODO_LISTS_MAX,
  addTodoLocalDays,
  isSopReviewOverdue,
  todoLocalTime,
  vietnamHolidays,
  weekdayOf,
  zId,
  zMyWorkWeekCapacityInput,
  zNoteAcceptSummary,
  zNoteKnowledgeSearchInput,
  zTimeZone,
  zTodoAcceptSuggestions,
  zonedDate,
  zonedInstant,
  type Interval,
  type MyWorkDayCapacity,
  type MyWorkDayCapacityStatus,
  type MyWorkWeekCapacityResult,
  type NoteDocKind,
  type NoteKnowledgeCitation,
  type NoteSopStatus,
  type NoteVyStatus,
  type NoteWritten,
  type ProjectTaskProjectEntry,
  type TodoAcceptSuggestionsResult,
  type TodoPlanFreeWindow,
  type WorkingHours,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { canOpen, insertRecordLink } from './links.ts';
import { lockNote, lockNotesEraseShared } from './locks.ts';
import {
  assertAuthor,
  assertNotInTrash,
  clearsSopVerification,
  hasWholeOrgScope,
  loadForChange,
  recordNoteVersionSnapshot,
} from './notes.ts';
import { TODO_SUMMARY_COLUMNS, detailsOf, due, lockTodoSortOrder, placeFrontBatch, remindAt, todoSummaryRow } from './todos.ts';

const MODULE = 'notes';
const ALL_MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

function userOf(actor: QueryContext['actor'] | CommandContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function stripDangerousHtmlElements(text: string): string {
  let out = text;
  for (const tag of ['script', 'style', 'svg', 'iframe', 'object', 'embed']) {
    const open = `<${tag}`;
    const close = `</${tag}`;
    let lower = out.toLowerCase();
    let searchFrom = 0;
    while (searchFrom < lower.length) {
      const idx = lower.indexOf(open, searchFrom);
      if (idx < 0) break;
      const nextCh = lower[idx + open.length];
      if (nextCh !== undefined && !/[\s>/]/.test(nextCh)) {
        searchFrom = idx + open.length;
        continue;
      }
      const endTag = lower.indexOf(close, idx + open.length);
      if (endTag < 0) {
        out = out.slice(0, idx);
        break;
      }
      const closeGt = out.indexOf('>', endTag + close.length);
      const cutTo = closeGt >= 0 ? closeGt + 1 : endTag + close.length;
      out = out.slice(0, idx) + ' ' + out.slice(cutTo);
      lower = out.toLowerCase();
      searchFrom = idx + 1;
    }
  }
  return out;
}

function findHtmlTagEnd(text: string, openIndex: number): number {
  let quote: "'" | '"' | null = null;
  for (let i = openIndex + 1; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '<') return -1;
    if (ch === '>') return i;
  }
  return -1;
}

function stripHtmlTags(raw: string): string {
  const withoutDangerous = stripDangerousHtmlElements(raw);
  let out = '';
  let i = 0;
  while (i < withoutDangerous.length) {
    if (withoutDangerous[i] === '<') {
      if (withoutDangerous.startsWith('<!--', i)) {
        const end = withoutDangerous.indexOf('-->', i + 4);
        if (end >= 0) {
          out += ' ';
          i = end + 3;
          continue;
        }
      } else if (
        withoutDangerous[i + 1] === '!' ||
        withoutDangerous[i + 1] === '?' ||
        /^<\/?[A-Za-z][A-Za-z0-9:-]*(?:[\s/>]|$)/.test(withoutDangerous.slice(i, i + 64))
      ) {
        const end = findHtmlTagEnd(withoutDangerous, i);
        if (end >= 0) {
          out += ' ';
          i = end + 1;
          continue;
        }
      }
    }
    out += withoutDangerous[i];
    i += 1;
  }
  return out.replace(/\s+/g, ' ').trim();
}

export const notesVyStatus = defineQuery({
  name: 'notes.vy.status',
  input: z.strictObject({}),
  access: ALL_MEMBERS,
  handler: async (ctx): Promise<NoteVyStatus> => {
    const userId = userOf(ctx.actor);
    if (ctx.role === null) {
      return { available: false, reason: 'forbidden', resetOn: null };
    }
    if (!ctx.installed(MODULE)) {
      return { available: false, reason: 'off', resetOn: null };
    }

    const allowed = await sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx);
    if (allowed.rows[0]?.ok !== true) {
      return { available: false, reason: 'forbidden', resetOn: null };
    }

    const agentRow = await ctx.trx
      .selectFrom('ludy_kernel.agent')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('kind', '=', 'member_vy')
      .where('member_user_id', '=', userId)
      .executeTakeFirst();
    if (agentRow && agentRow.status !== 'active') {
      return { available: false, reason: 'forbidden', resetOn: null };
    }
    const agentId = agentRow?.id ?? null;

    const stopped = await sql<{ stopped: boolean }>`
      SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
        SELECT 1 FROM ludy_kernel.kill_switch k
         WHERE k.org_id = ${ctx.orgId}::uuid
           AND k.released_at IS NULL
           AND (
             k.scope = 'org'
             OR (k.scope = 'module' AND k.target = ${MODULE})
             OR (${agentId}::uuid IS NOT NULL AND k.scope = 'agent' AND k.target = ${agentId}::text)
           )
      ) AS stopped`.execute(ctx.trx);
    if (stopped.rows[0]?.stopped === true) {
      return { available: false, reason: 'paused', resetOn: null };
    }

    const budget = await sql<{ spent: boolean; reset_on: string }>`
      SELECT ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${MODULE}, ${agentId}::uuid) AS spent,
             pg_catalog.to_char(
               (pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE ${DEFAULT_TIME_ZONE}) + pg_catalog.make_interval(months => 1))::date,
               'YYYY-MM-DD'
             ) AS reset_on`
      .execute(ctx.trx);
    if (budget.rows[0]?.spent === true) {
      return { available: false, reason: 'budget', resetOn: budget.rows[0].reset_on ?? null };
    }

    return { available: true, reason: null, resetOn: null };
  },
});

export const notesVyAccepted = defineQuery({
  name: 'notes.vy.accepted',
  input: z.strictObject({
    noteId: zId,
    summaryRunId: zId.optional(),
    todoRunId: zId.optional(),
  }),
  access: ALL_MEMBERS,
  handler: async (ctx, input): Promise<{ summaryAccepted: boolean; todosAccepted: boolean }> => {
    const userId = userOf(ctx.actor);
    let summaryAccepted = false;
    if (input.summaryRunId !== undefined) {
      const noteRow = await ctx.trx
        .selectFrom('ludy_notes.note')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.noteId)
        .where('author_user_id', '=', userId)
        .where(sql<boolean>`${input.summaryRunId}::uuid = ANY(summary_run_ids)`)
        .executeTakeFirst();
      summaryAccepted = noteRow !== undefined;
    }

    let todosAccepted = false;
    if (input.todoRunId !== undefined) {
      const todoRow = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('source_run_id', '=', input.todoRunId)
        .limit(1)
        .executeTakeFirst();
      todosAccepted = todoRow !== undefined;
    }

    return { summaryAccepted, todosAccepted };
  },
});

export const noteAcceptSummary = defineCommand({
  name: 'notes.note.accept_summary',
  input: zNoteAcceptSummary,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.note', id: input.noteId }),
  handler: async (ctx, input): Promise<NoteWritten> => {
    const userId = userOf(ctx.actor);
    const before = await loadForChange(ctx, input.noteId, (row) => assertAuthor(row, userId));
    assertNotInTrash(before);
    const existingRun = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select('summary_run_ids')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (input.runId !== undefined && existingRun?.summary_run_ids?.includes(input.runId)) {
      throw new DomainError('VY_RUN_ALREADY_ACCEPTED', 409, 'Bản tóm tắt của lượt chạy này đã được áp dụng rồi');
    }
    if (before.revision !== input.revision) {
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', {
        revision: before.revision,
      });
    }

    const cleanSummary = stripHtmlTags(input.summary);
    const cleanBullets = input.bullets.map(stripHtmlTags).filter((b) => b.length > 0);
    if (cleanSummary.length === 0 && cleanBullets.length === 0) {
      throw new DomainError('VALIDATION', 400, 'Tóm tắt không được để trống');
    }

    const section = [cleanSummary, cleanBullets.map((b) => `- ${b}`).join('\n')].filter((part) => part.length > 0).join('\n\n');
    const nextBody =
      input.mode === 'replace'
        ? section
        : before.body.trim().length > 0
          ? `${before.body.trimEnd()}\n\n${section}`
          : section;
    if (nextBody.length > NOTE_BODY_MAX) {
      throw new DomainError('NOTE_TOO_LONG', 422, 'Nội dung ghi chú sau khi chèn vượt quá giới hạn cho phép');
    }

    if (nextBody !== before.body) {
      await recordNoteVersionSnapshot(ctx, before);
    }
    const clearsVerification = clearsSopVerification(before, nextBody !== before.body);

    const row = await ctx.trx
      .updateTable('ludy_notes.note')
      .set({
        body: nextBody,
        tainted: true,
        ...(clearsVerification ? { verified_by: null, verified_at: null } : {}),
        last_edited_by: userId,
        ...(input.runId !== undefined
          ? {
              summary_run_ids: sql`CASE WHEN ${input.runId}::uuid = ANY(ludy_notes.note.summary_run_ids) THEN ludy_notes.note.summary_run_ids ELSE pg_catalog.array_append(ludy_notes.note.summary_run_ids, ${input.runId}::uuid) END`,
            }
          : {}),
        revision: before.revision + 1,
        updated_at: sql<Date>`GREATEST(updated_at, ${ctx.now})`,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .where('revision', '=', input.revision)
      .returning(['id', 'revision'])
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu');
    }

    ctx.audit({
      noteId: row.id,
      revision: row.revision,
      mode: input.mode,
      changed: clearsVerification ? ['body', 'tainted', 'verifiedBy', 'verifiedAt'] : ['body', 'tainted'],
      ...(clearsVerification ? { needsReview: true } : {}),
      ...(input.runId !== undefined ? { vyRunId: input.runId } : {}),
    });
    return { noteId: row.id, revision: row.revision };
  },
});

export const todoAcceptSuggestions = defineCommand({
  name: 'notes.todo.accept_suggestions',
  input: zTodoAcceptSuggestions,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.note', id: input.noteId }),
  handler: async (ctx, input): Promise<TodoAcceptSuggestionsResult> => {
    const userId = userOf(ctx.actor);
    const assertSourceNoteCurrent = async () => {
      const current = await ctx.trx
        .selectFrom('ludy_notes.note')
        .select(['id', 'revision', 'deleted_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.noteId)
        .executeTakeFirst();
      if (!current) {
        throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú');
      }
      if (current.deleted_at !== null) {
        throw new DomainError('NOTE_IN_TRASH', 409, 'Ghi chú đang ở thùng rác; hãy khôi phục trước');
      }
      if (current.revision !== input.noteRevision) {
        throw new DomainError('NOTE_REVISION_CONFLICT', 409, 'Ghi chú vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', {
          revision: current.revision,
        });
      }
      return current;
    };
    // Verify note readability and baseline revision under caller RLS before acquiring any lock so probing an
    // unreadable note returns 404 immediately without lock-wait timing leakage.
    let note = await assertSourceNoteCurrent();
    // Verify caller access to optional link target before acquiring locks or rebalancing sort keys.
    if (input.link && !(await canOpen(ctx, input.link.targetType, input.link.targetId))) {
      throw new DomainError('NOTE_LINK_TARGET_NOT_FOUND', 404, 'Không tìm thấy bản ghi để gắn liên kết');
    }
    // Hold shared notes.erase before reading committed note revision / acquiring todo_accept_run / todo_sort_order /
    // notes.note so personalDataErase shared-note redactions cannot commit or race past stale MVCC revision reads.
    await lockNotesEraseShared(ctx);
    if (input.runId !== undefined) {
      // Serialize concurrent accepts per (org, owner, runId) before reading note/prior rows so partial-purged runs
      // (e.g. source_run_seq = 0 removed while source_run_seq >= 1 survives) cannot race past the prior check.
      const lockKey = `ludy_notes.todo_accept_run:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}:${input.runId.toLowerCase()}`;
      await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
    }
    let sortKeys: string[] = [];
    if (input.items.length > 0) {
      // Serialize sort-key allocation before re-reading locked note revision/deleted_at so edits/deletes during a lock wait are caught.
      await lockTodoSortOrder(ctx, userId);
    }
    // Hold a shared per-note advisory lock before re-reading revision/deleted_at so noteUpdate/noteDelete/noteRestoreVersion
    // wait until todo inserts commit without hitting note_update RLS on shared org notes read by plain members.
    await lockNote(ctx, input.noteId, true);
    note = await assertSourceNoteCurrent();
    if (input.runId !== undefined) {
      // Any surviving to-do from this run (live or in trash, at any source_run_seq) blocks replay; if every
      // created to-do was permanently purged (which in normal retention happens >= 30 days after deletion, once
      // the Vy run's 30-day cached result has also expired), explicit user re-run cleanly starts again at seq = 0.
      const prior = await ctx.trx
        .selectFrom('ludy_notes.todo')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('source_run_id', '=', input.runId)
        .limit(1)
        .executeTakeFirst();
      if (prior) {
        throw new DomainError('VY_RUN_ALREADY_ACCEPTED', 409, 'Các việc gợi ý của lượt chạy này đã được lưu rồi');
      }
    }

    const createdReversed: string[] = [];
    if (input.items.length > 0) {
      sortKeys = await placeFrontBatch(ctx, input.items.length);
      // Re-verify right before inserts so concurrent edits/trashes while rebalancing abort before writing todos.
      note = await assertSourceNoteCurrent();
    }
    for (let i = input.items.length - 1; i >= 0; i -= 1) {
      const item = input.items[i]!;
      const sortKey = sortKeys[i]!;
      const when = due({ dueOn: item.dueOn, dueTime: item.dueTime, timeZone: item.timeZone });
      const remind = remindAt(item.reminder, when, ctx.now);
      const seq = input.runId !== undefined ? input.items.length - 1 - i : null;
      let inserted: { id: string };
      try {
        inserted = await ctx.trx
          .insertInto('ludy_notes.todo')
          .values({
            org_id: ctx.orgId,
            owner_user_id: userId,
            title: item.title,
            details: detailsOf(item.details),
            checklist: '[]',
            ...when,
            remind_at: remind.at,
            reminded_at: remind.passed ? ctx.now : null,
            sort_key: sortKey,
            source_note_id: input.noteId,
            source_run_id: input.runId ?? null,
            source_run_seq: seq,
            tainted: true,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
      } catch (error: unknown) {
        const pgErr = error as { code?: string; constraint?: string };
        if (pgErr.code === '23505' && pgErr.constraint === 'todo_source_run_once_uq') {
          throw new DomainError('VY_RUN_ALREADY_ACCEPTED', 409, 'Các việc gợi ý của lượt chạy này đã được lưu rồi');
        }
        throw error;
      }
      createdReversed.push(inserted.id);
    }

    const todoIds = createdReversed.reverse();
    if (input.link) {
      for (const todoId of todoIds) {
        await insertRecordLink(ctx, { kind: 'todo', id: todoId }, userId, input.link.targetType, input.link.targetId);
      }
    }
    ctx.audit({
      noteId: input.noteId,
      noteRevision: note.revision,
      created: todoIds.length,
      todoIds,
      ...(input.runId !== undefined ? { vyRunId: input.runId } : {}),
      ...(input.link ? { target: 'private' as const } : {}),
    });
    return { noteId: input.noteId, created: todoIds.length, todoIds };
  },
});

const MINUTE_MS = 60_000;
const CALENDAR_EVENT_MAX_MS = 31 * 86_400_000;
const WEEK_CAPACITY_QUERY_LIMIT = 1000;
const FREE_WINDOWS_MAX = 48;
const WEEK_PLAN_TODOS_CAP = 80;
const WEEK_PLAN_TASKS_CAP = 40;

function formatMinuteOfDay(minute: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.round(minute)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function localMinuteOfInstant(ms: number, timeZone: string): number {
  const hhmm = todoLocalTime(new Date(ms), timeZone);
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].filter((r) => r.end > r.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Interval[] = [];
  for (const item of sorted) {
    const prev = out.at(-1);
    if (!prev || item.start > prev.end) {
      out.push({ start: item.start, end: item.end });
    } else if (item.end > prev.end) {
      prev.end = item.end;
    }
  }
  return out;
}

function sumIntervalMinutes(intervals: readonly Interval[]): number {
  let totalMs = 0;
  for (const item of intervals) {
    if (item.end > item.start) totalMs += item.end - item.start;
  }
  return Math.round(totalMs / MINUTE_MS);
}

function overlapIntervalMinutes(a: readonly Interval[], b: readonly Interval[]): number {
  let totalMs = 0;
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ai = a[i]!;
    const bj = b[j]!;
    const lo = Math.max(ai.start, bj.start);
    const hi = Math.min(ai.end, bj.end);
    if (hi > lo) totalMs += hi - lo;
    if (ai.end <= bj.end) i += 1;
    else j += 1;
  }
  return Math.round(totalMs / MINUTE_MS);
}

function workIntervalsForDay(
  dayStartMs: number,
  dayEndMs: number,
  effectiveHours: WorkingHours,
): Interval[] {
  if (dayEndMs <= dayStartMs) return [];
  const zoneStartDate = zonedDate(effectiveHours.timeZone, dayStartMs);
  const zoneEndDate = zonedDate(effectiveHours.timeZone, dayEndMs - 1);
  const candidateDates = zoneStartDate === zoneEndDate ? [zoneStartDate] : [zoneStartDate, zoneEndDate];

  const workRanges: Interval[] = [];
  for (const d of candidateDates) {
    const wd = weekdayOf(d);
    for (const w of effectiveHours.windows) {
      if (w.weekday !== wd) continue;
      const start = Math.max(dayStartMs, zonedInstant(effectiveHours.timeZone, d, w.start));
      const end = Math.min(dayEndMs, zonedInstant(effectiveHours.timeZone, d, w.end));
      if (end > start) workRanges.push({ start, end });
    }
  }
  return mergeIntervals(workRanges);
}

function clipIntervalsToDay(
  dayStartMs: number,
  dayEndMs: number,
  intervals: readonly Interval[],
): Interval[] {
  const ranges: Interval[] = [];
  for (const b of intervals) {
    const start = Math.max(dayStartMs, b.start);
    const end = Math.min(dayEndMs, b.end);
    if (end > start) ranges.push({ start, end });
  }
  return mergeIntervals(ranges);
}

function toFreeWindow(
  startMs: number,
  endMs: number,
  dayEndMs: number,
  timeZone: string,
  minMinutes: number,
): TodoPlanFreeWindow | null {
  const minutes = Math.floor((endMs - startMs) / MINUTE_MS);
  if (minutes < minMinutes) return null;
  const startMinute = Math.max(0, Math.min(1439, localMinuteOfInstant(startMs, timeZone)));
  const rawEndMinute = endMs >= dayEndMs ? 1440 : localMinuteOfInstant(endMs, timeZone);
  // Guard rare DST fall-back repeated-hour boundaries where local wall-clock end wraps <= start.
  const endMinute = Math.min(1440, Math.max(startMinute + 1, rawEndMinute === 0 ? 1440 : rawEndMinute));
  return {
    startMinute,
    endMinute,
    startTime: formatMinuteOfDay(startMinute),
    endTime: formatMinuteOfDay(endMinute),
    minutes: Math.min(1440, minutes),
  };
}

function subtractBusyFromWork(
  mergedWork: readonly Interval[],
  mergedBusy: readonly Interval[],
  dayEndMs: number,
  timeZone: string,
  minMinutes: number,
): TodoPlanFreeWindow[] {
  const free: TodoPlanFreeWindow[] = [];
  for (const w of mergedWork) {
    let cursor = w.start;
    for (const b of mergedBusy) {
      if (b.end <= cursor) continue;
      if (b.start >= w.end) break;
      if (b.start > cursor) {
        const win = toFreeWindow(cursor, b.start, dayEndMs, timeZone, minMinutes);
        if (win) free.push(win);
      }
      if (b.end > cursor) cursor = Math.min(w.end, b.end);
      if (cursor >= w.end) break;
    }
    if (cursor < w.end) {
      const win = toFreeWindow(cursor, w.end, dayEndMs, timeZone, minMinutes);
      if (win) free.push(win);
    }
    if (free.length >= FREE_WINDOWS_MAX) break;
  }
  return free.slice(0, FREE_WINDOWS_MAX);
}

/** Computes bounded free working-hour windows on `date` (`YYYY-MM-DD`) in `timeZone`, subtracting `busy` intervals. */
export function computeFreeWindowsForDay(params: {
  date: string;
  timeZone: string;
  hours: WorkingHours;
  saved: boolean;
  busy: readonly Interval[];
  minMinutes?: number;
}): TodoPlanFreeWindow[] {
  const minMinutes = params.minMinutes ?? TODO_DURATION_MIN;
  const dayStartMs = zonedInstant(params.timeZone, params.date, 0);
  const dayEndMs = zonedInstant(params.timeZone, addTodoLocalDays(params.date, 1), 0);
  if (dayEndMs <= dayStartMs) return [];

  const effectiveHours: WorkingHours = params.saved
    ? params.hours
    : { timeZone: params.timeZone, windows: DEFAULT_WORKING_HOURS.windows };

  const mergedWork = workIntervalsForDay(dayStartMs, dayEndMs, effectiveHours);
  const mergedBusy = clipIntervalsToDay(dayStartMs, dayEndMs, params.busy);
  return subtractBusyFromWork(mergedWork, mergedBusy, dayEndMs, params.timeZone, minMinutes);
}

/**
 * Deterministic multi-day focus capacity and free-window model (#9782, Epic #9780):
 * computes per-day working capacity, in-hours external busy subtraction, gross planned to-do
 * timeblock load (preserving overlapping/after-hours overbooking for overload detection),
 * remaining focus capacity, overload status, and bounded free windows across 1..7 days.
 */
export function computeWeekCapacityAndWindows(params: {
  fromDay: string;
  days: number;
  timeZone: string;
  hours: WorkingHours;
  saved: boolean;
  allBusy: readonly Interval[];
  externalBusy: readonly Interval[];
  plannedTodoIntervals: readonly Interval[];
  skipVietnamHolidays: boolean;
  minWindowMinutes?: number;
}): MyWorkWeekCapacityResult {
  const dayCount = Math.max(1, Math.min(MY_WORK_WEEK_CAPACITY_MAX_DAYS, Math.trunc(params.days)));
  const minWindowMinutes = params.minWindowMinutes ?? TODO_DURATION_MIN;
  const effectiveHours: WorkingHours = params.saved
    ? params.hours
    : { timeZone: params.timeZone, windows: DEFAULT_WORKING_HOURS.windows };

  const dayList: string[] = [];
  const years = new Set<number>();
  for (let i = 0; i < dayCount; i += 1) {
    const day = addTodoLocalDays(params.fromDay, i);
    dayList.push(day);
    years.add(Number(day.slice(0, 4)));
  }

  const holidayByDate = new Map<string, string>();
  for (const year of years) {
    for (const holiday of vietnamHolidays(year)) {
      holidayByDate.set(holiday.date, holiday.name);
    }
  }

  const dayCapacities: MyWorkDayCapacity[] = [];
  let totalWorkingMinutes = 0;
  let totalExternalBusyMinutes = 0;
  let totalPlannedTodoMinutes = 0;
  let totalAvailableFocusMinutes = 0;
  let overloadedDays = 0;

  for (const day of dayList) {
    const dayStartMs = zonedInstant(params.timeZone, day, 0);
    const dayEndMs = zonedInstant(params.timeZone, addTodoLocalDays(day, 1), 0);
    const holidayName = holidayByDate.get(day) ?? null;
    const isHolidayOff = params.skipVietnamHolidays && holidayName !== null;

    const mergedWork = isHolidayOff ? [] : workIntervalsForDay(dayStartMs, dayEndMs, effectiveHours);
    const workingMinutes = sumIntervalMinutes(mergedWork);

    const mergedExternalBusy = mergedWork.length > 0 ? clipIntervalsToDay(dayStartMs, dayEndMs, params.externalBusy) : [];
    const externalBusyMinutes = mergedWork.length > 0 ? overlapIntervalMinutes(mergedWork, mergedExternalBusy) : 0;

    // Gross sum of active timeblocked to-do minutes on this day (unmerged so double-booked or after-hours
    // timeblocks surface accurately as overload against workingMinutes - externalBusyMinutes).
    let plannedTodoMinutes = 0;
    for (const todoInterval of params.plannedTodoIntervals) {
      const startMs = Math.max(dayStartMs, todoInterval.start);
      const endMs = Math.min(dayEndMs, todoInterval.end);
      if (endMs > startMs) {
        plannedTodoMinutes += Math.round((endMs - startMs) / MINUTE_MS);
      }
    }

    const freeWindows =
      mergedWork.length > 0
        ? subtractBusyFromWork(
            mergedWork,
            clipIntervalsToDay(dayStartMs, dayEndMs, params.allBusy),
            dayEndMs,
            params.timeZone,
            minWindowMinutes,
          )
        : [];

    let availableFocusMinutes = 0;
    let utilizationPct = 0;
    let status: MyWorkDayCapacityStatus = 'off_day';
    if (workingMinutes > 0) {
      const totalLoad = externalBusyMinutes + plannedTodoMinutes;
      availableFocusMinutes = Math.max(0, workingMinutes - totalLoad);
      const overloaded = totalLoad > workingMinutes;
      const roundedPct = Math.round((totalLoad / workingMinutes) * 100);
      utilizationPct = overloaded ? Math.max(101, roundedPct) : roundedPct;
      status = overloaded
        ? 'overloaded'
        : utilizationPct >= 80
          ? 'tight'
          : utilizationPct >= 40
            ? 'balanced'
            : 'free';
    }

    totalWorkingMinutes += workingMinutes;
    totalExternalBusyMinutes += externalBusyMinutes;
    totalPlannedTodoMinutes += plannedTodoMinutes;
    totalAvailableFocusMinutes += availableFocusMinutes;
    if (status === 'overloaded') overloadedDays += 1;

    dayCapacities.push({
      day,
      holidayName,
      workingMinutes,
      externalBusyMinutes,
      plannedTodoMinutes,
      availableFocusMinutes,
      utilizationPct,
      status,
      freeWindows,
    });
  }

  return {
    fromDay: params.fromDay,
    toDay: dayList[dayList.length - 1] ?? params.fromDay,
    timeZone: params.timeZone,
    workingHoursSaved: params.saved,
    days: dayCapacities,
    totals: {
      workingMinutes: totalWorkingMinutes,
      externalBusyMinutes: totalExternalBusyMinutes,
      plannedTodoMinutes: totalPlannedTodoMinutes,
      availableFocusMinutes: totalAvailableFocusMinutes,
      overloadedDays,
    },
  };
}

async function loadWeekCapacity(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  userId: string,
  params: { fromDay: string; days: number; timeZone: string; skipVietnamHolidays: boolean },
): Promise<MyWorkWeekCapacityResult> {
  const rangeStart = new Date(zonedInstant(params.timeZone, params.fromDay, 0));
  const rangeEnd = new Date(zonedInstant(params.timeZone, addTodoLocalDays(params.fromDay, params.days), 0));

  const [working, allBusy, externalRows, plannedTodoRows] = await Promise.all([
    workingHoursOf(ctx, userId),
    busyOf(ctx, userId, rangeStart, rangeEnd),
    ctx.trx
      .selectFrom('ludy_kernel.calendar_event')
      .select(['starts_at', 'ends_at'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .where('status', '=', 'active')
      .where('kind', '<>', 'todo')
      .where('starts_at', '<', rangeEnd)
      .where('starts_at', '>', new Date(rangeStart.getTime() - CALENDAR_EVENT_MAX_MS))
      .where('ends_at', '>', rangeStart)
      .limit(WEEK_CAPACITY_QUERY_LIMIT)
      .execute(),
    ctx.trx
      .selectFrom('ludy_notes.todo as t')
      .innerJoin('ludy_kernel.calendar_event as e', (join) =>
        join
          .onRef('e.org_id', '=', 't.org_id')
          .onRef('e.id', '=', 't.calendar_event_id')
          .on('e.user_id', '=', userId)
          .on('e.kind', '=', 'todo')
          .on('e.status', '=', 'active'),
      )
      .select(['e.starts_at', 'e.ends_at'])
      .where('t.org_id', '=', ctx.orgId)
      .where('t.owner_user_id', '=', userId)
      .where('t.status', '=', 'open')
      .where('t.deleted_at', 'is', null)
      .where('t.calendar_event_id', 'is not', null)
      .where('e.starts_at', '<', rangeEnd)
      .where('e.starts_at', '>=', new Date(rangeStart.getTime() - TODO_DURATION_MAX * MINUTE_MS))
      .where('e.ends_at', '>', rangeStart)
      .limit(WEEK_CAPACITY_QUERY_LIMIT)
      .execute(),
  ]);

  const externalBusy: Interval[] = externalRows.map((r) => ({
    start: new Date(r.starts_at).getTime(),
    end: new Date(r.ends_at).getTime(),
  }));

  const plannedTodoIntervals: Interval[] = plannedTodoRows
    .map((row) => ({
      start: new Date(row.starts_at).getTime(),
      end: new Date(row.ends_at).getTime(),
    }))
    .filter((iv) => iv.end > rangeStart.getTime() && iv.start < rangeEnd.getTime());

  return computeWeekCapacityAndWindows({
    fromDay: params.fromDay,
    days: params.days,
    timeZone: params.timeZone,
    hours: working.hours,
    saved: working.saved,
    allBusy,
    externalBusy,
    plannedTodoIntervals,
    skipVietnamHolidays: params.skipVietnamHolidays,
  });
}

// Multi-day personal focus capacity and free calendar windows for My Work (#9782, Epic #9780):
// readable by all org members for their own calendar and private to-dos only (RLS).
export const todoWeekCapacity = defineQuery({
  name: 'notes.todo.week_capacity',
  input: zMyWorkWeekCapacityInput,
  access: ALL_MEMBERS,
  handler: async (ctx, input): Promise<MyWorkWeekCapacityResult> => {
    const userId = userOf(ctx.actor);
    return loadWeekCapacity(ctx, userId, input);
  },
});

// Member-scoped open personal to-dos and today's free calendar windows for Vy daily planner (Notes v2 T4b #3563, Wave 14A #6751):
// writers only, bounded batch read under caller RLS.
export const notesVyPlanInputs = defineQuery({
  name: 'notes.vy.plan_inputs',
  input: z.strictObject({ timeZone: zTimeZone.optional(), date: z.iso.date().optional() }),
  access: WRITERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = new Date();
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const today = input.date ?? zonedDate(timeZone, now.getTime());
    const dayStart = new Date(zonedInstant(timeZone, today, 0));
    const dayEnd = new Date(zonedInstant(timeZone, addTodoLocalDays(today, 1), 0));
    const [todoRows, listRows, working, busy] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([...TODO_SUMMARY_COLUMNS, 'details'])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('status', '=', 'open')
        .where('deleted_at', 'is', null)
        .orderBy('due_on')
        .orderBy('priority')
        .orderBy('updated_at', 'desc')
        .orderBy('id')
        .limit(120)
        .execute(),
      ctx.trx
        .selectFrom('ludy_notes.todo_list')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is', null)
        .limit(TODO_LISTS_MAX)
        .execute(),
      workingHoursOf(ctx, userId),
      busyOf(ctx, userId, dayStart, dayEnd),
    ]);
    const listNames = new Map(listRows.map((l) => [l.id, l.name]));
    const freeWindows = computeFreeWindowsForDay({
      date: today,
      timeZone,
      hours: working.hours,
      saved: working.saved,
      busy,
    });
    return {
      today,
      freeWindows,
      todos: todoRows.map((row) => {
        const s = todoSummaryRow(row, now);
        const overdue = s.overdue || (s.dueOn !== null && s.dueOn < today);
        const group: 'overdue' | 'today' | 'later' | 'none' = overdue
          ? 'overdue'
          : s.dueOn === today
            ? 'today'
            : s.dueOn !== null
              ? 'later'
              : 'none';
        return {
          id: s.id,
          title: s.title,
          details: (row.details ?? '').trim().slice(0, 240) || null,
          priority: s.priority,
          tags: s.tags,
          dueOn: s.dueOn,
          dueTime: s.dueTime,
          durationMinutes: s.durationMinutes,
          overdue,
          group,
          listName: s.listId ? (listNames.get(s.listId) ?? null) : null,
          revision: s.revision,
        };
      }),
    };
  },
});

// Member-scoped unfiled editable notes and readable notebooks for Vy inbox organizer (Notes v2 E5b, #3563): writers only, bounded batch read under caller RLS.
export const notesVyOrganizeInputs = defineQuery({
  name: 'notes.vy.organize_inputs',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx) => {
    const userId = userOf(ctx.actor);
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    let notesQ = ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility', 'title', 'body', 'tags', 'revision', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('deleted_at', 'is', null)
      .where('archived_at', 'is', null)
      .where('notebook_id', 'is', null);
    notesQ = isManager
      ? notesQ.where((eb) => eb.or([eb('author_user_id', '=', userId), eb('visibility', '=', 'org')]))
      : notesQ.where('author_user_id', '=', userId);

    const [noteRows, notebookRows] = await Promise.all([
      notesQ.orderBy('updated_at', 'desc').orderBy('id', 'desc').limit(25).execute(),
      ctx.trx
        .selectFrom('ludy_notes.notebook')
        .select(['id', 'name', 'visibility'])
        .where('org_id', '=', ctx.orgId)
        .where((eb) => eb.or([eb('author_user_id', '=', userId), eb('visibility', '=', 'org')]))
        .orderBy('pinned', 'desc')
        .orderBy('sort_key')
        .orderBy('id')
        .limit(50)
        .execute(),
    ]);

    return {
      notes: noteRows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body,
        tags: Array.isArray(r.tags) ? r.tags : [],
        visibility: r.visibility as 'private' | 'org',
        updatedAt: new Date(r.updated_at).toISOString(),
        canEditTags: r.author_user_id === userId,
        revision: r.revision,
      })),
      notebooks: notebookRows.map((nb) => ({
        id: nb.id,
        name: nb.name,
        visibility: nb.visibility as 'private' | 'org',
      })),
    };
  },
});

const KNOWLEDGE_STOP_WORDS = new Set([
  // Vietnamese common question / filler words (diacritic-folded)
  'la', 'gi', 'nhu', 'the', 'nao', 'co', 'cua', 'va', 'cho', 'toi', 'minh', 'biet', 've', 'trong', 'cac', 'mot',
  'nhung', 'khong', 'duoc', 'voi', 'tai', 'sao', 'bao', 'nhieu', 'khi', 'hay', 'hoi', 'vy', 'xem', 'tim', 'giup',
  'ghi', 'chu', 'nay', 'kia', 'do', 'thi', 'ma', 'nen', 'can', 'de', 'tu', 'den', 'ra', 'vao', 'o',
  // English common question / filler words
  'what', 'how', 'when', 'where', 'why', 'who', 'which', 'is', 'are', 'was', 'were', 'do', 'does', 'did',
  'can', 'could', 'should', 'would', 'the', 'and', 'for', 'with', 'from', 'about', 'into', 'this', 'that',
  'our', 'my', 'your', 'in', 'on', 'to', 'of', 'at', 'by', 'an', 'be', 'it', 'please', 'ask', 'note', 'notes',
]);

function foldKnowledgeText(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/đ/gi, 'd')
    .toLowerCase();
}

function extractKnowledgeKeywords(question: string): string[] {
  const folded = foldKnowledgeText(question);
  const tokens = folded.match(/[a-z0-9]{2,}/g) ?? [];
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    if (KNOWLEDGE_STOP_WORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    filtered.push(token);
    if (filtered.length >= 8) break;
  }
  if (filtered.length > 0) return filtered;
  for (const token of tokens) {
    if (seen.has(token)) continue;
    seen.add(token);
    filtered.push(token);
    if (filtered.length >= 6) break;
  }
  return filtered;
}

function escapeIlikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function stripMarkdownForExcerpt(raw: string): string {
  const plain = stripHtmlTags(raw)
    .replace(/\[\[[^\]|]+\|([^\]]+)\]\]/g, '$1')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~>#]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain;
}

function buildKnowledgeExcerpt(body: string, title: string, keywords: readonly string[]): string {
  const cleaned = stripMarkdownForExcerpt(body) || stripMarkdownForExcerpt(title);
  if (cleaned.length <= NOTE_KNOWLEDGE_QA_EXCERPT_MAX) return cleaned;

  const folded = foldKnowledgeText(cleaned);
  let hitIndex = -1;
  for (const kw of keywords) {
    const idx = folded.indexOf(kw);
    if (idx >= 0 && (hitIndex < 0 || idx < hitIndex)) {
      hitIndex = idx;
    }
  }

  if (hitIndex <= 60) {
    return `${cleaned.slice(0, NOTE_KNOWLEDGE_QA_EXCERPT_MAX - 1).trimEnd()}…`;
  }
  const start = Math.max(0, hitIndex - 80);
  const budget = NOTE_KNOWLEDGE_QA_EXCERPT_MAX - 2;
  const slice = cleaned.slice(start, start + budget).trim();
  const suffix = start + budget < cleaned.length ? '…' : '';
  return `…${slice}${suffix}`.slice(0, NOTE_KNOWLEDGE_QA_EXCERPT_MAX);
}

// Member-scoped caller RLS-filtered knowledge base search for @Vy Q&A (Wave 17A Slice 3, #8345; Wave 26 Slice 3, #9589; ADR-0037, ADR-0049):
// searches ONLY the caller's own private notes + shared org notes (never trashed notes, never another member's private notes),
// excludes archived notes/SOPs by default unless `includeArchived === true`, applies caller-scoped filters (`scope`, `notebookId`),
// hydrates notebook & SOP governance metadata, and deterministically boosts active verified SOPs above rough notes.
export const notesVyKnowledgeSearch = defineQuery({
  name: 'notes.vy.knowledge_search',
  input: zNoteKnowledgeSearchInput,
  access: ALL_MEMBERS,
  handler: async (ctx, input): Promise<NoteKnowledgeCitation[]> => {
    const userId = userOf(ctx.actor);
    const questionSlice = input.question.trim().slice(0, 200);
    const keywords = extractKnowledgeKeywords(questionSlice);
    const rankQuery = keywords.length > 0 ? keywords.join(' ') : questionSlice;
    const candidateLimit = Math.min(40, Math.max(input.limit * 4, 24));
    const ilikeFallback = `%${escapeIlikePattern(questionSlice.slice(0, 64))}%`;
    const scope = input.scope ?? 'all';
    const includeArchived = input.includeArchived === true;
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());

    let query = ctx.trx
      .selectFrom('ludy_notes.note as n')
      .leftJoin('ludy_notes.notebook as nb', (join) =>
        join
          .onRef('nb.id', '=', 'n.notebook_id')
          .on('nb.org_id', '=', ctx.orgId)
          .on((eb) => eb.or([eb('nb.author_user_id', '=', userId), eb('nb.visibility', '=', 'org')])),
      )
      .select([
        'n.id',
        'n.title',
        'n.body',
        'n.tags',
        'n.visibility',
        'n.editable_by_org',
        'n.revision',
        'n.updated_at',
        'n.doc_kind',
        'n.sop_status',
        'n.review_due_on',
        'n.verified_at',
        'n.archived_at',
        'n.tainted',
        'nb.name as notebook_name',
      ])
      .where('n.org_id', '=', ctx.orgId)
      .where('n.deleted_at', 'is', null)
      // Defense-in-depth on top of PG SELECT RLS: caller sees only own private notes + shared org notes.
      .where((eb) => eb.or([eb('n.author_user_id', '=', userId), eb('n.visibility', '=', 'org')]));

    if (!includeArchived) {
      query = query
        .where('n.archived_at', 'is', null)
        .where((eb) => eb.or([eb('n.sop_status', 'is', null), eb('n.sop_status', '<>', 'archived')]));
    }

    if (scope === 'active_sop') {
      query = query.where('n.doc_kind', '=', 'sop').where('n.sop_status', '=', 'active');
    } else if (scope === 'org') {
      query = query.where('n.visibility', '=', 'org');
    } else if (scope === 'private') {
      query = query.where('n.visibility', '=', 'private').where('n.author_user_id', '=', userId);
    }

    if (input.notebookId !== undefined) {
      // Require joined notebook row to be caller-readable (RLS + author/org check) so foreign private notebookIds yield 0 rows.
      query = query.where('n.notebook_id', '=', input.notebookId).where('nb.id', 'is not', null);
    }

    const rows = await query
      .where((eb) => {
        const predicates: Expression<SqlBool>[] = [sql<boolean>`n.search @@ ludy_kernel.search_query(${questionSlice})`];
        if (rankQuery !== questionSlice) {
          predicates.push(sql<boolean>`n.search @@ ludy_kernel.search_query(${rankQuery})`);
        }
        for (const kw of keywords) {
          predicates.push(sql<boolean>`n.search @@ ludy_kernel.search_query(${kw})`);
        }
        if (keywords.length === 0) {
          predicates.push(eb('n.title', 'ilike', ilikeFallback));
          predicates.push(eb('n.body', 'ilike', ilikeFallback));
        }
        return eb.or(predicates);
      })
      .orderBy(
        sql`COALESCE(pg_catalog.ts_rank(n.search, ludy_kernel.search_query(${rankQuery})), 0)
          + CASE
              WHEN n.archived_at IS NULL AND n.doc_kind = 'sop' AND n.sop_status = 'active' AND n.verified_at IS NOT NULL THEN 0.35
              WHEN n.archived_at IS NULL AND n.doc_kind = 'sop' AND n.sop_status = 'active' THEN 0.15
              ELSE 0
            END`,
        'desc',
      )
      .orderBy('n.updated_at', 'desc')
      .orderBy('n.id', 'asc')
      .limit(candidateLimit)
      .execute();

    const scored = rows.map((row) => {
      const docKind: NoteDocKind = row.doc_kind === 'sop' ? 'sop' : 'note';
      const sopStatus: NoteSopStatus | null =
        docKind === 'sop'
          ? row.sop_status === 'active' || row.sop_status === 'archived' || row.sop_status === 'draft'
            ? row.sop_status
            : 'draft'
          : null;
      const reviewDueOn = docKind === 'sop' ? (row.review_due_on ?? null) : null;
      const verifiedAt = docKind === 'sop' && row.verified_at !== null ? new Date(row.verified_at).toISOString() : null;
      const reviewOverdue = isSopReviewOverdue(docKind, sopStatus, reviewDueOn, todayIso);
      const archivedAt = row.archived_at !== null ? new Date(row.archived_at).toISOString() : null;
      const isActiveVerifiedSop =
        docKind === 'sop' && sopStatus === 'active' && verifiedAt !== null && archivedAt === null && !reviewOverdue;

      const foldedTitle = foldKnowledgeText(row.title);
      const foldedTags = foldKnowledgeText(Array.isArray(row.tags) ? row.tags.join(' ') : '');
      const foldedBody = foldKnowledgeText(row.body);
      let score = 0;
      let matchedKeywords = 0;
      for (const kw of keywords) {
        const inTitle = foldedTitle.includes(kw);
        const inTags = foldedTags.includes(kw);
        const inBody = foldedBody.includes(kw);
        if (inTitle || inTags || inBody) {
          matchedKeywords += 1;
          score += (inTitle ? 4 : 0) + (inTags ? 2 : 0) + (inBody ? 1 : 0);
        }
      }
      if (keywords.length > 0 && matchedKeywords === keywords.length) {
        score += 6;
      }
      // Deterministic ranking boost: prioritize active verified SOPs above rough notes and drafts; demote archived records when included.
      if (archivedAt !== null || sopStatus === 'archived') {
        score -= 3;
      } else if (isActiveVerifiedSop) {
        score += reviewOverdue ? 2 : 5;
      } else if (docKind === 'sop' && sopStatus === 'active') {
        score += reviewOverdue ? 1 : 2;
      }
      const updatedMs = new Date(row.updated_at).getTime();
      return {
        row,
        docKind,
        sopStatus,
        reviewDueOn,
        reviewOverdue,
        verifiedAt,
        archivedAt,
        isActiveVerifiedSop,
        score,
        updatedMs,
      };
    });

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isActiveVerifiedSop) - Number(a.isActiveVerifiedSop) ||
        b.updatedMs - a.updatedMs ||
        a.row.id.localeCompare(b.row.id),
    );

    return scored.slice(0, input.limit).map((item) => ({
      noteId: item.row.id,
      title: item.row.title,
      visibility: item.row.visibility as 'private' | 'org',
      editableByOrg: Boolean(item.row.editable_by_org),
      revision: item.row.revision,
      updatedAt: new Date(item.row.updated_at).toISOString(),
      excerpt: buildKnowledgeExcerpt(item.row.body, item.row.title, keywords),
      docKind: item.docKind,
      sopStatus: item.sopStatus,
      reviewDueOn: item.reviewDueOn,
      reviewOverdue: item.reviewOverdue,
      verifiedAt: item.verifiedAt,
      archivedAt: item.archivedAt,
      notebookName: item.row.notebook_name ?? null,
      tainted: Boolean(item.row.tainted),
    }));
  },
});

const DAILY_REVIEW_BUCKET_LIMIT = 50;
const DAILY_REVIEW_UPCOMING_LIMIT = 30;
const DAILY_REVIEW_OPEN_TASK_STATUSES = ['todo', 'in_progress', 'waiting', 'in_review'] as const;

interface KernelTaskItem {
  id: string;
  title: string;
  status: string;
  due: string | null;
}

// Member-scoped End-of-Day Shutdown Ritual inputs (Wave 17C Slice 3, #8351, ADR-0037, ADR-0049):
// strictly caller-scoped personal to-dos (`owner_user_id = userId`) plus caller's own assigned team tasks
// under caller RLS (`tenant_scope`, `le_scope`, `private_project_scope`). Writers only, bounded reads.
export const notesVyDailyReviewInputs = defineQuery({
  name: 'notes.vy.daily_review_inputs',
  input: z.strictObject({ timeZone: zTimeZone.optional(), date: z.iso.date().optional() }),
  access: WRITERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = new Date();
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const today = input.date ?? zonedDate(timeZone, now.getTime());
    const tomorrow = addTodoLocalDays(today, 1);
    const dayStart = new Date(zonedInstant(timeZone, today, 0));
    const dayEnd = new Date(zonedInstant(timeZone, tomorrow, 0));
    const isOwner = ctx.role === 'owner';

    const [completedTodoRows, unfinishedTodoRows, upcomingTodoRows, completedTaskRows, openTasksResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([...TODO_SUMMARY_COLUMNS])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('status', '=', 'done')
        .where('deleted_at', 'is', null)
        .where('done_at', '>=', dayStart)
        .where('done_at', '<', dayEnd)
        .orderBy('done_at', 'desc')
        .orderBy('id', 'desc')
        .limit(DAILY_REVIEW_BUCKET_LIMIT)
        .execute(),
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([...TODO_SUMMARY_COLUMNS])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('status', '=', 'open')
        .where('deleted_at', 'is', null)
        .where('due_on', 'is not', null)
        .where('due_on', '<=', today)
        .orderBy('due_on')
        .orderBy('priority')
        .orderBy('updated_at', 'desc')
        .orderBy('id')
        .limit(DAILY_REVIEW_BUCKET_LIMIT)
        .execute(),
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([...TODO_SUMMARY_COLUMNS])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('status', '=', 'open')
        .where('deleted_at', 'is', null)
        .where((eb) => eb.or([eb('due_on', 'is', null), eb('due_on', '>', today)]))
        .orderBy('due_on')
        .orderBy('priority')
        .orderBy('updated_at', 'desc')
        .orderBy('id')
        .limit(DAILY_REVIEW_UPCOMING_LIMIT)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.task as t')
        .select(['t.id', 't.title', 't.done_at'])
        .where('t.org_id', '=', ctx.orgId)
        .where('t.status', '=', 'done')
        .where('t.done_at', '>=', dayStart)
        .where('t.done_at', '<', dayEnd)
        .where((eb) =>
          eb.or([
            eb(
              't.assignee_position_id',
              'in',
              eb.selectFrom('ludy_kernel.position').select('id').where('org_id', '=', ctx.orgId).where('holder_user_id', '=', userId),
            ),
            ...(isOwner ? [eb('t.assignee_position_id', 'is', null)] : []),
          ]),
        )
        .orderBy('t.done_at', 'desc')
        .orderBy('t.id', 'desc')
        .limit(DAILY_REVIEW_BUCKET_LIMIT)
        .execute(),
      ctx.query<{ tasks: KernelTaskItem[] }>('kernel.task.list', {
        mine: true,
        status: [...DAILY_REVIEW_OPEN_TASK_STATUSES],
      }),
    ]);

    const openTasks = openTasksResult.status === 'ok' ? openTasksResult.value.tasks : [];
    const taskIds = [
      ...new Set([
        ...completedTaskRows.map((t) => t.id),
        ...openTasks.map((t) => t.id),
      ]),
    ].slice(0, PROJECT_TASK_MAP_LIMIT);
    const projectLookup =
      taskIds.length > 0
        ? await ctx.query<ProjectTaskProjectEntry[]>('projects.task_projects', { taskIds })
        : null;
    const projectByTask = new Map(
      projectLookup && projectLookup.status === 'ok'
        ? projectLookup.value.flatMap((entry) =>
            entry.project?.name ? [[entry.taskId, entry.project.name] as const] : [],
          )
        : [],
    );

    const completedTodos = completedTodoRows.map((row) => {
      const s = todoSummaryRow(row, now);
      return {
        id: s.id,
        kind: 'todo' as const,
        title: s.title,
        priority: s.priority,
        tags: s.tags,
        projectName: null as string | null,
        completedAt: s.doneAt ?? s.updatedAt,
      };
    });
    const completedTasks = completedTaskRows
      .filter((row) => row.done_at !== null)
      .map((row) => ({
        id: row.id,
        kind: 'task' as const,
        title: row.title,
        priority: null as 1 | 2 | 3 | 4 | null,
        tags: [] as string[],
        projectName: projectByTask.get(row.id) ?? null,
        completedAt: new Date(row.done_at as Date).toISOString(),
      }));

    const completedToday = [...completedTodos, ...completedTasks]
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.id.localeCompare(b.id))
      .slice(0, DAILY_REVIEW_BUCKET_LIMIT);

    const unfinishedTodos = unfinishedTodoRows.map((row) => {
      const s = todoSummaryRow(row, now);
      const overdue = s.dueOn !== null && s.dueOn < today;
      return {
        id: s.id,
        kind: 'todo' as const,
        title: s.title,
        priority: s.priority,
        dueOn: s.dueOn,
        overdue,
        tags: s.tags,
        revision: s.revision,
        projectName: null as string | null,
      };
    });

    const unfinishedTasks: Array<{
      id: string;
      kind: 'task';
      title: string;
      priority: null;
      dueOn: string | null;
      overdue: boolean;
      tags: string[];
      revision: null;
      projectName: string | null;
    }> = [];
    const upcomingTasks: Array<{
      id: string;
      kind: 'task';
      title: string;
      priority: null;
      dueOn: string | null;
      tags: string[];
      revision: null;
      projectName: string | null;
    }> = [];

    for (const task of openTasks) {
      const dueOn = task.due === null ? null : zonedDate(timeZone, new Date(task.due).getTime());
      const projectName = projectByTask.get(task.id) ?? null;
      if (dueOn !== null && dueOn <= today) {
        unfinishedTasks.push({
          id: task.id,
          kind: 'task',
          title: task.title,
          priority: null,
          dueOn,
          overdue: dueOn < today,
          tags: [],
          revision: null,
          projectName,
        });
      } else {
        upcomingTasks.push({
          id: task.id,
          kind: 'task',
          title: task.title,
          priority: null,
          dueOn,
          tags: [],
          revision: null,
          projectName,
        });
      }
    }

    const unfinishedTodayAndOverdue = [...unfinishedTodos, ...unfinishedTasks]
      .sort((a, b) => {
        if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
        const da = a.dueOn ?? '9999-12-31';
        const db = b.dueOn ?? '9999-12-31';
        if (da !== db) return da.localeCompare(db);
        const pa = a.priority ?? 5;
        const pb = b.priority ?? 5;
        if (pa !== pb) return pa - pb;
        return a.id.localeCompare(b.id);
      })
      .slice(0, DAILY_REVIEW_BUCKET_LIMIT);

    const upcomingTodos = upcomingTodoRows.map((row) => {
      const s = todoSummaryRow(row, now);
      return {
        id: s.id,
        kind: 'todo' as const,
        title: s.title,
        priority: s.priority,
        dueOn: s.dueOn,
        tags: s.tags,
        revision: s.revision,
        projectName: null as string | null,
      };
    });

    const upcomingCandidates = [...upcomingTodos, ...upcomingTasks]
      .sort((a, b) => {
        const da = a.dueOn ?? '9999-12-31';
        const db = b.dueOn ?? '9999-12-31';
        if (da !== db) return da.localeCompare(db);
        const pa = a.priority ?? 5;
        const pb = b.priority ?? 5;
        if (pa !== pb) return pa - pb;
        return a.id.localeCompare(b.id);
      })
      .slice(0, DAILY_REVIEW_UPCOMING_LIMIT);

    const completedTodosToday = completedToday.filter((item) => item.kind === 'todo').length;
    const completedTasksToday = completedToday.filter((item) => item.kind === 'task').length;
    const unfinishedToday = unfinishedTodayAndOverdue.filter((item) => !item.overdue).length;
    const overdue = unfinishedTodayAndOverdue.filter((item) => item.overdue).length;

    return {
      today,
      tomorrow,
      completedToday,
      unfinishedTodayAndOverdue,
      upcomingCandidates,
      counts: {
        completedToday: completedToday.length,
        completedTodosToday,
        completedTasksToday,
        unfinishedToday,
        overdue,
      },
    };
  },
});

// Internal member-scoped weekly focus planner inputs for @Vy (Wave 29A Slice 1, #9782, Epic #9780):
// writers only; bounded to at most 80 open personal to-dos and 40 assigned open team tasks,
// attaching project metadata dynamically via ctx.installed('projects') without importing @ludy/mod-projects.
export const notesVyWeekPlanInputs = defineQuery({
  name: 'notes.vy.week_plan_inputs',
  input: z.strictObject({
    fromDay: z.iso.date().optional(),
    days: z.number().int().min(1).max(MY_WORK_WEEK_CAPACITY_MAX_DAYS).default(MY_WORK_WEEK_CAPACITY_MAX_DAYS),
    timeZone: zTimeZone.optional(),
    skipVietnamHolidays: z.boolean().default(true),
  }),
  access: WRITERS,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = new Date();
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const today = zonedDate(timeZone, now.getTime());
    const fromDay = input.fromDay ?? today;

    const [capacity, todoRows, listRows, openTasksResult] = await Promise.all([
      loadWeekCapacity(ctx, userId, {
        fromDay,
        days: input.days,
        timeZone,
        skipVietnamHolidays: input.skipVietnamHolidays,
      }),
      ctx.trx
        .selectFrom('ludy_notes.todo')
        .select([...TODO_SUMMARY_COLUMNS, 'details'])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('status', '=', 'open')
        .where('deleted_at', 'is', null)
        .orderBy('due_on')
        .orderBy('priority')
        .orderBy('updated_at', 'desc')
        .orderBy('id')
        .limit(WEEK_PLAN_TODOS_CAP)
        .execute(),
      ctx.trx
        .selectFrom('ludy_notes.todo_list')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('owner_user_id', '=', userId)
        .where('deleted_at', 'is', null)
        .limit(TODO_LISTS_MAX)
        .execute(),
      ctx.query<{ tasks: KernelTaskItem[] }>('kernel.task.list', {
        mine: true,
        status: [...DAILY_REVIEW_OPEN_TASK_STATUSES],
      }),
    ]);

    const openTasks = openTasksResult.status === 'ok' ? openTasksResult.value.tasks : [];
    const sortedTasks = [...openTasks]
      .sort((a, b) => {
        if (a.due === b.due) return a.id.localeCompare(b.id);
        if (a.due === null) return 1;
        if (b.due === null) return -1;
        return a.due.localeCompare(b.due);
      })
      .slice(0, WEEK_PLAN_TASKS_CAP);

    const taskIds = sortedTasks.map((t) => t.id).slice(0, PROJECT_TASK_MAP_LIMIT);
    const projectsInstalled = ctx.installed('projects');
    const [projectLookup, focusTodoTaskRows] = await Promise.all([
      // Always probe projects.task_projects when installed (even with taskIds = []) so per-org apps_off /
      // entitlements (ADR-0053) set projectsAvailable accurately, matching notes.my_work.
      projectsInstalled
        ? ctx.query<ProjectTaskProjectEntry[]>('projects.task_projects', { taskIds })
        : Promise.resolve(null),
      taskIds.length > 0
        ? ctx.trx
            .selectFrom('ludy_notes.todo')
            .select('task_id')
            .distinct()
            .where('org_id', '=', ctx.orgId)
            .where('owner_user_id', '=', userId)
            .where('status', '=', 'open')
            .where('deleted_at', 'is', null)
            .where('calendar_event_id', 'is not', null)
            .where('task_id', 'in', taskIds)
            .execute()
        : Promise.resolve([]),
    ]);

    const projectByTask = new Map(
      projectLookup && projectLookup.status === 'ok'
        ? projectLookup.value.flatMap((entry) => (entry.project ? [[entry.taskId, entry.project] as const] : []))
        : [],
    );
    const focusTaskIds = new Set(focusTodoTaskRows.map((r) => r.task_id).filter((id): id is string => id !== null));
    const listNames = new Map(listRows.map((l) => [l.id, l.name]));

    return {
      today,
      fromDay,
      toDay: capacity.toDay,
      timeZone,
      projectsAvailable: projectLookup?.status === 'ok',
      capacity,
      todos: todoRows.map((row) => {
        const s = todoSummaryRow(row, now);
        const overdue = s.overdue || (s.dueOn !== null && s.dueOn < today);
        return {
          id: s.id,
          title: s.title,
          details: (row.details ?? '').trim().slice(0, 240) || null,
          priority: s.priority,
          tags: s.tags,
          dueOn: s.dueOn,
          dueTime: s.dueTime,
          deadlineDate: s.deadlineDate,
          durationMinutes: s.durationMinutes,
          calendarEventId: s.calendarEventId,
          taskId: s.taskId,
          overdue,
          listName: s.listId ? (listNames.get(s.listId) ?? null) : null,
          revision: s.revision,
        };
      }),
      tasks: sortedTasks.map((task) => {
        const dueOn = task.due === null ? null : zonedDate(timeZone, new Date(task.due).getTime());
        const project = projectByTask.get(task.id) ?? null;
        return {
          id: task.id,
          title: task.title,
          status: task.status,
          due: task.due,
          dueOn,
          overdue: dueOn !== null && dueOn < today,
          projectId: project?.id ?? null,
          projectName: project?.name ?? null,
          hasFocusBlock: focusTaskIds.has(task.id),
        };
      }),
    };
  },
});

export interface NotesWikiSopAuditPageInput {
  id: string;
  title: string;
  excerpt: string;
  docKind: NoteDocKind;
  sopStatus: NoteSopStatus | null;
  reviewDueOn: string | null;
  reviewOverdue: boolean;
  verifiedAt: string | null;
  parentNoteId: string | null;
  childCount: number;
  inboundLinkCount: number;
  tags: string[];
  updatedAt: string;
  daysSinceUpdate: number;
}

export interface NotesWikiSopAuditPackInput {
  id: string;
  title: string;
  roleLabel: string | null;
  itemCount: number;
  requiredItemCount: number;
  assigneeCount: number;
  completedAssignees: number;
  pendingAckCount: number;
  outdatedAckCount: number;
  overdueAssignees: number;
  itemNoteIds: string[];
}

export interface NotesWikiSopAuditInputs {
  asOfDate: string;
  notebookId: string | null;
  notebookName: string | null;
  aiAllowed: boolean;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  pages: NotesWikiSopAuditPageInput[];
  packs: NotesWikiSopAuditPackInput[];
  truncated: boolean;
}

function isoDateOnly(value: Date | string | null): string | null {
  if (value === null) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

// Wave 34D Slice 3 (Refs #10721, ADR-0037): read-only input builder for metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter.
// Structurally excludes private notes (`visibility = 'org'` only), requires whole-org writer scope (`viewer` -> 403),
// caps scanned shared pages at 40 with bounded excerpts, and aggregates Onboarding SOP Pack completion with zero member PII.
export const notesVyWikiSopAuditInputs = defineQuery({
  name: 'notes.vy.wiki_sop_audit_inputs',
  input: z.strictObject({
    notebookId: zId.optional(),
  }),
  access: WRITERS,
  handler: async (ctx, input): Promise<NotesWikiSopAuditInputs> => {
    const userId = userOf(ctx.actor);
    if (!(await hasWholeOrgScope(ctx.trx))) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên phạm vi toàn tổ chức mới kiểm tra được Wiki & SOP dùng chung');
    }

    let notebookId: string | null = null;
    let notebookName: string | null = null;
    if (input.notebookId !== undefined) {
      const nb = await ctx.trx
        .selectFrom('ludy_notes.notebook')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.notebookId)
        .where('visibility', '=', 'org')
        .executeTakeFirst();
      if (!nb) {
        throw new DomainError('NOTEBOOK_NOT_FOUND', 404, 'Không tìm thấy sổ ghi chú dùng chung này');
      }
      notebookId = nb.id;
      notebookName = nb.name;
    }

    // Evaluate org/member AI gate using the same checks as notesVyStatus without leaking private state.
    let aiAllowed = false;
    let aiStopped = false;
    let aiBudgetSpent = false;
    if (ctx.installed(MODULE)) {
      const [vyUseRes, agentRow] = await Promise.all([
        sql<{ ok: boolean }>`SELECT ludy_kernel.ctx_vy_use() AS ok`.execute(ctx.trx),
        ctx.trx
          .selectFrom('ludy_kernel.agent')
          .select(['id', 'status'])
          .where('org_id', '=', ctx.orgId)
          .where('kind', '=', 'member_vy')
          .where('member_user_id', '=', userId)
          .executeTakeFirst(),
      ]);
      const vyEnabled = vyUseRes.rows[0]?.ok === true && (!agentRow || agentRow.status === 'active');
      if (vyEnabled) {
        aiAllowed = true;
        const agentId = agentRow?.id ?? null;
        const [stoppedRes, budgetRes] = await Promise.all([
          sql<{ stopped: boolean }>`
            SELECT ludy_kernel.global_kill_switch_on('ai') OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (
                   k.scope = 'org'
                   OR (k.scope = 'module' AND k.target = ${MODULE})
                   OR (${agentId}::uuid IS NOT NULL AND k.scope = 'agent' AND k.target = ${agentId}::text)
                 )
            ) AS stopped`.execute(ctx.trx),
          sql<{ spent: boolean }>`
            SELECT ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, ${MODULE}, ${agentId}::uuid) AS spent`
            .execute(ctx.trx),
        ]);
        aiStopped = stoppedRes.rows[0]?.stopped === true;
        aiBudgetSpent = budgetRes.rows[0]?.spent === true;
      }
    }

    const now = new Date();
    const asOfDate = zonedDate(DEFAULT_TIME_ZONE, now.getTime());

    let notesQ = ctx.trx
      .selectFrom('ludy_notes.note')
      .select([
        'id',
        'title',
        'body',
        'doc_kind',
        'sop_status',
        'review_due_on',
        'verified_at',
        'parent_note_id',
        'tags',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('visibility', '=', 'org')
      .where('deleted_at', 'is', null)
      .where('archived_at', 'is', null)
      .where((eb) => eb.or([eb('sop_status', 'is', null), eb('sop_status', '!=', 'archived')]));

    if (notebookId !== null) {
      notesQ = notesQ.where('notebook_id', '=', notebookId);
    }

    let packsQ = ctx.trx
      .selectFrom('ludy_notes.sop_onboarding_pack as p')
      .select(['p.id', 'p.title', 'p.role_label'])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.active', '=', true);

    if (notebookId !== null) {
      packsQ = packsQ.where(({ exists, selectFrom }) =>
        exists(
          selectFrom('ludy_notes.sop_onboarding_pack_item as pi')
            .innerJoin('ludy_notes.note as pn', (join) =>
              join.onRef('pn.org_id', '=', 'pi.org_id').onRef('pn.id', '=', 'pi.note_id'),
            )
            .select(sql`1`.as('one'))
            .whereRef('pi.org_id', '=', 'p.org_id')
            .whereRef('pi.pack_id', '=', 'p.id')
            .where('pn.notebook_id', '=', notebookId)
            .where('pn.visibility', '=', 'org')
            .where('pn.doc_kind', '=', 'sop')
            .where('pn.sop_status', '=', 'active')
            .where('pn.deleted_at', 'is', null)
            .where('pn.archived_at', 'is', null),
        ),
      );
    }

    const [noteRowsRaw, packRowsRaw] = await Promise.all([
      notesQ
        .orderBy('updated_at', 'asc')
        .orderBy('id', 'asc')
        .limit(NOTE_WIKI_SOP_AUDIT_PAGES_MAX + 1)
        .execute(),
      packsQ
        .orderBy('p.created_at', 'desc')
        .orderBy('p.id', 'desc')
        .limit(NOTE_WIKI_SOP_AUDIT_PACKS_MAX + 1)
        .execute(),
    ]);

    const pagesTruncated = noteRowsRaw.length > NOTE_WIKI_SOP_AUDIT_PAGES_MAX;
    const noteRows = pagesTruncated ? noteRowsRaw.slice(0, NOTE_WIKI_SOP_AUDIT_PAGES_MAX) : noteRowsRaw;
    const packsTruncated = packRowsRaw.length > NOTE_WIKI_SOP_AUDIT_PACKS_MAX;
    const packRows = packsTruncated ? packRowsRaw.slice(0, NOTE_WIKI_SOP_AUDIT_PACKS_MAX) : packRowsRaw;
    let assignmentsTruncated = false;
    let acksTruncated = false;

    const childCountById = new Map<string, number>();
    const inboundLinkCountById = new Map<string, number>();
    const scannedIds = noteRows.map((r) => r.id);

    if (scannedIds.length > 0) {
      const [childRows, inboundRes] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_notes.note')
          .select(['parent_note_id', sql<number>`count(*)::int`.as('cnt')])
          .where('org_id', '=', ctx.orgId)
          .where('visibility', '=', 'org')
          .where('deleted_at', 'is', null)
          .where('archived_at', 'is', null)
          .where('parent_note_id', 'in', scannedIds)
          .groupBy('parent_note_id')
          .execute(),
        sql<{ target_id: string; cnt: number }>`
          SELECT t.target_id::text AS target_id, count(DISTINCT n.id)::int AS cnt
            FROM ludy_notes.note n
            CROSS JOIN LATERAL pg_catalog.unnest(n.linked_note_ids) AS t(target_id)
           WHERE n.org_id = ${ctx.orgId}::uuid
             AND n.visibility = 'org'
             AND n.deleted_at IS NULL
             AND n.archived_at IS NULL
             AND n.linked_note_ids && ${scannedIds}::uuid[]
             AND t.target_id = ANY(${scannedIds}::uuid[])
             AND t.target_id <> n.id
           GROUP BY t.target_id
        `.execute(ctx.trx),
      ]);

      for (const row of childRows) {
        if (row.parent_note_id) {
          childCountById.set(row.parent_note_id, Number(row.cnt) || 0);
        }
      }
      for (const row of inboundRes.rows) {
        inboundLinkCountById.set(row.target_id, Number(row.cnt) || 0);
      }
    }

    const msPerDay = 86_400_000;
    const pages: NotesWikiSopAuditPageInput[] = noteRows.map((row) => {
      const updatedDate = row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at);
      const diffMs = Math.max(0, now.getTime() - updatedDate.getTime());
      const daysSinceUpdate = Math.floor(diffMs / msPerDay);
      const docKind = (row.doc_kind === 'sop' ? 'sop' : 'note') as NoteDocKind;
      const sopStatus = (row.sop_status ?? null) as NoteSopStatus | null;
      const reviewDueOn = isoDateOnly(row.review_due_on);
      const verifiedAt = row.verified_at ? new Date(row.verified_at).toISOString() : null;
      const excerpt = stripMarkdownForExcerpt(row.body).slice(0, NOTE_WIKI_SOP_AUDIT_EXCERPT_MAX);
      return {
        id: row.id,
        title: row.title,
        excerpt,
        docKind,
        sopStatus,
        reviewDueOn,
        reviewOverdue: isSopReviewOverdue(docKind, sopStatus, reviewDueOn, asOfDate),
        verifiedAt,
        parentNoteId: row.parent_note_id,
        childCount: childCountById.get(row.id) ?? 0,
        inboundLinkCount: inboundLinkCountById.get(row.id) ?? 0,
        tags: Array.isArray(row.tags) ? row.tags : [],
        updatedAt: updatedDate.toISOString(),
        daysSinceUpdate,
      };
    });

    const packs: NotesWikiSopAuditPackInput[] = [];
    if (packRows.length > 0) {
      const packIds = packRows.map((p) => p.id);
      const [itemRows, assignmentRowsRaw] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_notes.sop_onboarding_pack_item as i')
          .innerJoin('ludy_notes.note as n', (join) =>
            join.onRef('n.org_id', '=', 'i.org_id').onRef('n.id', '=', 'i.note_id'),
          )
          .select([
            'i.pack_id',
            'i.note_id',
            'i.required',
            'n.revision',
            'n.notebook_id',
          ])
          .where('i.org_id', '=', ctx.orgId)
          .where('i.pack_id', 'in', packIds)
          .where('n.visibility', '=', 'org')
          .where('n.doc_kind', '=', 'sop')
          .where('n.sop_status', '=', 'active')
          .where('n.deleted_at', 'is', null)
          .where('n.archived_at', 'is', null)
          .orderBy('i.position', 'asc')
          .orderBy('i.id', 'asc')
          .limit(NOTE_WIKI_SOP_AUDIT_PACKS_MAX * SOP_ONBOARDING_PACK_ITEMS_MAX)
          .execute(),
        ctx.trx
          .selectFrom('ludy_notes.sop_onboarding_assignment')
          .select(['pack_id', 'assignee_user_id', 'due_on'])
          .where('org_id', '=', ctx.orgId)
          .where('pack_id', 'in', packIds)
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .limit(NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX + 1)
          .execute(),
      ]);

      assignmentsTruncated = assignmentRowsRaw.length > NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX;
      const assignmentRows = assignmentsTruncated
        ? assignmentRowsRaw.slice(0, NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX)
        : assignmentRowsRaw;

      const itemsByPack = new Map<
        string,
        Array<{ noteId: string; required: boolean; revision: number; notebookId: string | null }>
      >();
      const allPackNoteIds = new Set<string>();
      for (const item of itemRows) {
        const list = itemsByPack.get(item.pack_id) ?? [];
        list.push({
          noteId: item.note_id,
          required: Boolean(item.required),
          revision: item.revision,
          notebookId: item.notebook_id,
        });
        itemsByPack.set(item.pack_id, list);
        allPackNoteIds.add(item.note_id);
      }

      const assignmentsByPack = new Map<string, Array<{ assigneeUserId: string; dueOn: string | null }>>();
      const allAssigneeIds = new Set<string>();
      for (const assignment of assignmentRows) {
        const list = assignmentsByPack.get(assignment.pack_id) ?? [];
        list.push({
          assigneeUserId: assignment.assignee_user_id,
          dueOn: isoDateOnly(assignment.due_on),
        });
        assignmentsByPack.set(assignment.pack_id, list);
        allAssigneeIds.add(assignment.assignee_user_id);
      }

      const ackLimit = NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX * SOP_ONBOARDING_PACK_ITEMS_MAX;
      const ackRowsRaw =
        allPackNoteIds.size > 0 && allAssigneeIds.size > 0
          ? await ctx.trx
              .selectFrom('ludy_notes.note_read_ack as a')
              .innerJoin('ludy_notes.sop_onboarding_assignment as s', (join) =>
                join
                  .onRef('s.org_id', '=', 'a.org_id')
                  .onRef('s.assignee_user_id', '=', 'a.user_id'),
              )
              .innerJoin('ludy_notes.sop_onboarding_pack_item as i', (join) =>
                join
                  .onRef('i.org_id', '=', 's.org_id')
                  .onRef('i.pack_id', '=', 's.pack_id')
                  .onRef('i.note_id', '=', 'a.note_id'),
              )
              .select(['a.user_id', 'a.note_id', 'a.acknowledged_revision'])
              .distinct()
              .where('a.org_id', '=', ctx.orgId)
              .where('s.pack_id', 'in', packIds)
              .where('a.user_id', 'in', [...allAssigneeIds])
              .where('a.note_id', 'in', [...allPackNoteIds])
              .limit(ackLimit + 1)
              .execute()
          : [];

      acksTruncated = ackRowsRaw.length > ackLimit;
      const ackRows = acksTruncated ? ackRowsRaw.slice(0, ackLimit) : ackRowsRaw;

      const ackByUserNote = new Map<string, number>();
      for (const ack of ackRows) {
        ackByUserNote.set(`${ack.user_id}:${ack.note_id}`, ack.acknowledged_revision);
      }

      for (const pack of packRows) {
        const packItems = itemsByPack.get(pack.id) ?? [];
        if (notebookId !== null && !packItems.some((item) => item.notebookId === notebookId)) {
          continue;
        }
        const packAssignments = assignmentsByPack.get(pack.id) ?? [];
        const requiredItems = packItems.filter((i) => i.required);
        let completedAssignees = 0;
        let pendingAckCount = 0;
        let outdatedAckCount = 0;
        let overdueAssignees = 0;

        for (const assignment of packAssignments) {
          let allRequiredDone = true;
          for (const item of packItems) {
            const ackRev = ackByUserNote.get(`${assignment.assigneeUserId}:${item.noteId}`);
            if (ackRev === undefined) {
              pendingAckCount += 1;
              if (item.required) allRequiredDone = false;
            } else if (ackRev < item.revision) {
              outdatedAckCount += 1;
              if (item.required) allRequiredDone = false;
            }
          }
          // Match computeItemsProgress() in onboarding-packs.ts (completed when all required items are acknowledged).
          const completed = allRequiredDone;
          if (completed) {
            completedAssignees += 1;
          } else if (assignment.dueOn !== null && assignment.dueOn < asOfDate) {
            overdueAssignees += 1;
          }
        }

        packs.push({
          id: pack.id,
          title: pack.title,
          roleLabel: pack.role_label,
          itemCount: packItems.length,
          requiredItemCount: requiredItems.length,
          assigneeCount: packAssignments.length,
          completedAssignees,
          pendingAckCount,
          outdatedAckCount,
          overdueAssignees,
          itemNoteIds: packItems.map((i) => i.noteId),
        });
      }
    }

    return {
      asOfDate,
      notebookId,
      notebookName,
      aiAllowed,
      aiStopped,
      aiBudgetSpent,
      pages,
      packs,
      truncated: pagesTruncated || packsTruncated || assignmentsTruncated || acksTruncated,
    };
  },
});

export const vyCommands = [noteAcceptSummary, todoAcceptSuggestions];
export const vyQueries = [
  notesVyStatus,
  notesVyAccepted,
  notesVyPlanInputs,
  notesVyOrganizeInputs,
  notesVyKnowledgeSearch,
  notesVyDailyReviewInputs,
  todoWeekCapacity,
  notesVyWeekPlanInputs,
  notesVyWikiSopAuditInputs,
];
