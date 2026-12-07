// SPDX-License-Identifier: AGPL-3.0-only
// Personal to-do .ics / webcal:// subscription feed (#6752, ADR-0067 D-3):
// Each member (owner, admin, or member) can hold at most one live revocable feed URL backed by SHA-256 token_sha256.
// Titles stay masked by default (include_titles = false) until explicitly enabled after reading the disclosure.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  zId,
  zTodoFeedCreate,
  zTodoFeedSetIncludeTitles,
  type TodoFeedCreated,
  type TodoFeedIncludeTitlesUpdated,
  type TodoFeedView,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const newTodoFeedToken = () => randomBytes(32).toString('base64url');
export const todoFeedTokenHash = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function requireUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return ctx.actor.userId;
}

async function revokeLiveTodoFeed(ctx: CommandContext, userId: string): Promise<boolean> {
  const done = await ctx.trx
    .updateTable('ludy_notes.todo_feed')
    .set({ revoked_at: ctx.now, updated_at: ctx.now })
    .where('org_id', '=', ctx.orgId)
    .where('owner_user_id', '=', userId)
    .where('revoked_at', 'is', null)
    .returning('id')
    .execute();
  return done.length > 0;
}

export const todoFeedGet = defineQuery({
  name: 'notes.todo_feed.get',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx): Promise<TodoFeedView | null> => {
    if (ctx.actor.type !== 'user') return null;
    const row = await ctx.trx
      .selectFrom('ludy_notes.todo_feed')
      .select(['created_at', 'updated_at', 'include_titles'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', ctx.actor.userId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return row
      ? {
          createdAt: row.created_at.toISOString(),
          updatedAt: row.updated_at.toISOString(),
          includeTitles: row.include_titles,
        }
      : null;
  },
});

export const todoFeedCreate = defineCommand({
  name: 'notes.todo_feed.create',
  input: zTodoFeedCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoFeedCreated> => {
    const userId = requireUser(ctx);
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_notes.todo_feed:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);
    const previous = await ctx.trx
      .selectFrom('ludy_notes.todo_feed')
      .select(['id', 'include_titles'])
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (previous) {
      await revokeLiveTodoFeed(ctx, userId);
    }
    const includeTitles = input.includeTitles ?? previous?.include_titles ?? false;
    const token = newTodoFeedToken();
    // created_at uses the DB transaction now() default so revoke_for_member compares cleanly against outbox_event.created_at.
    const inserted = await ctx.trx
      .insertInto('ludy_notes.todo_feed')
      .values({
        org_id: ctx.orgId,
        owner_user_id: userId,
        token_sha256: todoFeedTokenHash(token),
        include_titles: includeTitles,
      })
      .returning(['id', 'created_at', 'include_titles'])
      .executeTakeFirstOrThrow();
    ctx.audit({ todoFeedId: inserted.id, rotated: previous !== undefined, includeTitles: inserted.include_titles });
    return {
      token,
      includeTitles: inserted.include_titles,
      createdAt: inserted.created_at.toISOString(),
    };
  },
});

export const todoFeedSetIncludeTitles = defineCommand({
  name: 'notes.todo_feed.set_include_titles',
  input: zTodoFeedSetIncludeTitles,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<TodoFeedIncludeTitlesUpdated> => {
    const userId = requireUser(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_notes.todo_feed')
      .set({ include_titles: input.includeTitles, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('owner_user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .returning(['id', 'include_titles', 'updated_at'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('TODO_FEED_NOT_FOUND', 404, 'Bạn chưa tạo liên kết đăng ký lịch (.ics)');
    }
    ctx.audit({ todoFeedId: updated.id, includeTitles: updated.include_titles });
    return {
      includeTitles: updated.include_titles,
      updatedAt: updated.updated_at.toISOString(),
    };
  },
});

export const todoFeedRevoke = defineCommand({
  name: 'notes.todo_feed.revoke',
  runsWhenOff: 'revokes a personal to-do calendar feed link, so a leaked link can still be killed while the app is off',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx) => {
    const userId = requireUser(ctx);
    const revoked = await revokeLiveTodoFeed(ctx, userId);
    ctx.audit({ revoked });
    return { revoked };
  },
});

function parseMemberEventPayload(payload: unknown): { userId: string; newRole?: string } | null {
  try {
    const parsed = z.object({ userId: zId, newRole: z.string().optional() }).parse(payload);
    return typeof parsed.newRole === 'string'
      ? { userId: parsed.userId, newRole: parsed.newRole }
      : { userId: parsed.userId };
  } catch {
    return null;
  }
}

export const todoFeedRevokeForMember = defineCommand({
  name: 'notes.todo_feed.revoke_for_member',
  runsWhenOff: "revokes a leaving member's personal to-do calendar feed while the app is off",
  input: z.strictObject({ eventId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ tiến trình nền mới thực hiện được việc này');
    const event = await ctx.trx
      .selectFrom('ludy_kernel.outbox_event')
      .select(['type', 'payload', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.eventId)
      .executeTakeFirst();
    if (!event) return { revoked: 0 };
    const parsed = parseMemberEventPayload(event.payload);
    if (!parsed) return { revoked: 0 };
    const stops =
      event.type === 'kernel.member.removed' ||
      (event.type === 'kernel.member.role_changed' && parsed.newRole === 'viewer');
    if (!stops) return { revoked: 0 };
    const userId = parsed.userId;
    const { rows } = await sql<{ ids: string[] }>`
      SELECT ludy_notes.todo_feed_revoke_for_member(${userId}::uuid, ${event.created_at}::timestamptz, ${ctx.now}::timestamptz) AS ids
    `.execute(ctx.trx);
    const ids = rows[0]?.ids ?? [];
    ctx.audit({ member: userId, todo_feeds: ids });
    return { revoked: ids.length };
  },
});

export const todoFeedCommands = [todoFeedCreate, todoFeedSetIncludeTitles, todoFeedRevoke, todoFeedRevokeForMember];
export const todoFeedQueries = [todoFeedGet];
