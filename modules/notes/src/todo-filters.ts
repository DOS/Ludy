// SPDX-License-Identifier: AGPL-3.0-only
// Author-only saved smart filters on My Work (Wave 17C Slice 2, #8350, Refs #8339; ADR-0037).
// Strictly private to the owning active writer in a user context; audit rows record { filterId, pinned } only
// (never raw filter name, search query, or tag text), and no outbox event is emitted.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  TODO_FILTERS_MAX,
  TODO_FILTER_COLORS,
  zTodoFilterCreate,
  zTodoFilterCriteria,
  zTodoFilterRef,
  zTodoFilterUpdate,
  type TodoFilterColor,
  type TodoFilterCriteria,
  type TodoFilterDeleted,
  type TodoFilterSummary,
  type TodoFilterWritten,
  type TodoFiltersResponse,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type Actor, type CommandContext } from '@ludy/kernel-runtime';
import { lockNotesEraseShared } from './locks.ts';

const READERS = ['owner', 'admin', 'member', 'viewer'] as const;
const WRITERS = ['owner', 'admin', 'member'] as const;

const filterNotFound = () => new DomainError('TODO_FILTER_NOT_FOUND', 404, 'Không tìm thấy bộ lọc thông minh này');
const filterRevisionConflict = (revision: number) =>
  new DomainError('TODO_FILTER_REVISION_CONFLICT', 409, 'Bộ lọc này vừa được sửa ở nơi khác; hãy tải lại trước khi lưu', { revision });
const filterLimitReached = () =>
  new DomainError('TODO_FILTER_LIMIT_REACHED', 422, 'Bạn đã tạo tối đa 50 bộ lọc thông minh cá nhân');

const filterTarget = (input: { filterId: string }) => ({ type: 'notes.todo_filter', id: input.filterId });

function userOf(actor: Actor): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới truy cập được bộ lọc cá nhân');
  return actor.userId;
}

function colorOf(raw: string | null): TodoFilterColor | null {
  return raw !== null && (TODO_FILTER_COLORS as readonly string[]).includes(raw) ? (raw as TodoFilterColor) : null;
}

function normalizeCriteria(raw: TodoFilterCriteria): TodoFilterCriteria {
  const out: TodoFilterCriteria = {};
  if (raw.priorities !== undefined) {
    const unique = [...new Set(raw.priorities)];
    if (unique.length > 0) out.priorities = unique;
  }
  if (raw.tags !== undefined) {
    const unique = [...new Set(raw.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))];
    if (unique.length > 0) out.tags = unique;
  }
  if (raw.listId !== undefined) out.listId = raw.listId;
  if (raw.projectId !== undefined) out.projectId = raw.projectId;
  if (raw.dueBucket !== undefined) out.dueBucket = raw.dueBucket;
  if (raw.query !== undefined) {
    const trimmed = raw.query.trim();
    if (trimmed.length > 0) out.query = trimmed;
  }
  if (raw.scope !== undefined) out.scope = raw.scope;
  return out;
}

function parseCriteria(raw: unknown): TodoFilterCriteria {
  const parsed = zTodoFilterCriteria.safeParse(raw);
  return parsed.success ? normalizeCriteria(parsed.data) : {};
}

async function lockOwnerFilterCap(ctx: CommandContext, userId: string): Promise<void> {
  const key = `ludy_notes.todo_filter:${ctx.orgId.toLowerCase()}:${userId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(ctx.trx);
}

export const todoFilterList = defineQuery({
  name: 'notes.todo_filter.list',
  input: z.strictObject({}),
  access: READERS,
  handler: async (ctx): Promise<TodoFiltersResponse> => {
    const userId = userOf(ctx.actor);
    const rows = await ctx.trx
      .selectFrom('ludy_notes.todo_filter')
      .select(['id', 'name', 'icon', 'color', 'pinned', 'sort_order', 'criteria', 'revision', 'created_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .orderBy('pinned', 'desc')
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute();
    const filters: TodoFilterSummary[] = rows.map((r) => ({
      id: r.id,
      name: r.name,
      icon: r.icon,
      color: colorOf(r.color),
      pinned: r.pinned,
      sortOrder: r.sort_order,
      criteria: parseCriteria(r.criteria),
      revision: r.revision,
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
    return { filters };
  },
});

export const todoFilterCreate = defineCommand({
  name: 'notes.todo_filter.create',
  input: zTodoFilterCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoFilterWritten> => {
    const userId = userOf(ctx.actor);
    await lockNotesEraseShared(ctx);
    await lockOwnerFilterCap(ctx, userId);
    const existing = await ctx.trx
      .selectFrom('ludy_notes.todo_filter')
      .select(['id', 'sort_order'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .orderBy('sort_order', 'desc')
      .execute();
    if (existing.length >= TODO_FILTERS_MAX) throw filterLimitReached();
    const nextSortOrder = input.sortOrder ?? (existing.length > 0 ? Math.min(10_000, (existing[0]?.sort_order ?? 0) + 1) : 0);
    const criteria = normalizeCriteria(input.criteria);
    const row = await ctx.trx
      .insertInto('ludy_notes.todo_filter')
      .values({
        org_id: ctx.orgId,
        owner_user_id: userId,
        name: input.name,
        icon: input.icon,
        color: input.color,
        pinned: input.pinned,
        sort_order: nextSortOrder,
        criteria: JSON.stringify(criteria),
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning(['id', 'revision', 'pinned'])
      .executeTakeFirstOrThrow();
    ctx.audit({ filterId: row.id, pinned: row.pinned });
    return { filterId: row.id, revision: row.revision };
  },
});

export const todoFilterUpdate = defineCommand({
  name: 'notes.todo_filter.update',
  input: zTodoFilterUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: filterTarget,
  handler: async (ctx, input): Promise<TodoFilterWritten> => {
    const userId = userOf(ctx.actor);
    await lockNotesEraseShared(ctx);
    const before = await ctx.trx
      .selectFrom('ludy_notes.todo_filter')
      .select(['id', 'revision', 'sort_order'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('id', '=', input.filterId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw filterNotFound();
    if (before.revision !== input.revision) throw filterRevisionConflict(before.revision);
    const criteria = normalizeCriteria(input.criteria);
    const row = await ctx.trx
      .updateTable('ludy_notes.todo_filter')
      .set({
        name: input.name,
        icon: input.icon,
        color: input.color,
        pinned: input.pinned,
        sort_order: input.sortOrder ?? before.sort_order,
        criteria: JSON.stringify(criteria),
        revision: before.revision + 1,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('id', '=', input.filterId)
      .returning(['id', 'revision', 'pinned'])
      .executeTakeFirstOrThrow();
    ctx.audit({ filterId: row.id, pinned: row.pinned });
    return { filterId: row.id, revision: row.revision };
  },
});

export const todoFilterDelete = defineCommand({
  name: 'notes.todo_filter.delete',
  input: zTodoFilterRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: filterTarget,
  handler: async (ctx, input): Promise<TodoFilterDeleted> => {
    const userId = userOf(ctx.actor);
    await lockNotesEraseShared(ctx);
    const before = await ctx.trx
      .selectFrom('ludy_notes.todo_filter')
      .select(['id', 'pinned'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('id', '=', input.filterId)
      .forUpdate()
      .executeTakeFirst();
    if (!before) throw filterNotFound();
    await ctx.trx
      .deleteFrom('ludy_notes.todo_filter')
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('id', '=', input.filterId)
      .execute();
    ctx.audit({ filterId: before.id, pinned: before.pinned });
    return { filterId: before.id, deleted: true };
  },
});

export const todoFilterCommands = [todoFilterCreate, todoFilterUpdate, todoFilterDelete];
export const todoFilterQueries = [todoFilterList];
