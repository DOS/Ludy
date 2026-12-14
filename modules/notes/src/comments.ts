// SPDX-License-Identifier: AGPL-3.0-only
// Document review comments with @mentions on shared org notes (Wave 19B Slice 2, Refs #8778, Refs #8774).
// Strictly limited to shared ('org'), non-trashed notes; 1-level replies max; author-only body edits;
// resolve/reopen and delete by comment author, note author, or whole-org owner/admin; zero PII in responses/audit.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  NOTE_COMMENTS_LIST_LIMIT,
  zNoteCommentCreate,
  zNoteCommentDelete,
  zNoteCommentListInput,
  zNoteCommentResolve,
  zNoteCommentUpdate,
  type NoteCommentCreated,
  type NoteCommentDeleted,
  type NoteCommentItem,
  type NoteCommentResolved,
  type NoteCommentUpdated,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { lockNote, lockNotesEraseShared } from './locks.ts';
import { hasWholeOrgScope } from './notes.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

function requireHumanUser(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới thực hiện được thao tác bình luận ghi chú');
  }
  return ctx.actor.userId;
}

async function requireWholeOrg(trx: QueryContext['trx']): Promise<void> {
  if (!(await hasWholeOrgScope(trx))) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có phạm vi toàn tổ chức mới bình luận trên ghi chú dùng chung');
  }
}

function normalizeSectionHeading(raw: string | null | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length === 0 ? null : trimmed;
}

async function validateMentionedUserIds(
  trx: QueryContext['trx'],
  orgId: string,
  ids: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return [];
  const members = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('user_id', 'in', unique)
    .execute();
  if (members.length !== unique.length) {
    throw new DomainError('NOTE_COMMENT_INVALID_MENTION', 422, 'Một số thành viên được nhắc tên không thuộc tổ chức này');
  }
  return unique;
}

async function loadCommentUserNames(
  trx: QueryContext['trx'],
  ids: readonly string[],
): Promise<Map<string, string | null>> {
  const unique = [...new Set(ids)];
  const map = new Map<string, string | null>();
  if (unique.length === 0) return map;
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`
    SELECT user_id, email, display_name
      FROM ludy_kernel.member_profiles(${unique}::uuid[])`.execute(trx);
  for (const row of rows) {
    const name = row.display_name?.trim() || row.email?.trim() || null;
    map.set(row.user_id, name);
  }
  return map;
}

function rethrowCommentConstraintError(err: unknown): never {
  const pgErr = err as { code?: string; message?: string } | null;
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_COMMENT_ORG_ONLY')) {
    throw new DomainError('NOTE_COMMENT_ORG_ONLY', 422, 'Chỉ ghi chú dùng chung chưa xóa mới hỗ trợ bình luận');
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_COMMENT_PARENT_MISMATCH')) {
    throw new DomainError('NOTE_COMMENT_PARENT_MISMATCH', 422, 'Bình luận gốc không thuộc ghi chú này');
  }
  if (pgErr?.code === '23514' && pgErr.message?.includes('NOTE_COMMENT_MAX_DEPTH')) {
    throw new DomainError('NOTE_COMMENT_MAX_DEPTH', 422, 'Chỉ hỗ trợ trả lời tối đa 1 cấp bình luận');
  }
  if (pgErr?.code === '42501' && pgErr.message?.includes('NOTE_COMMENT_AUTHOR_ONLY')) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới sửa được nội dung bình luận này');
  }
  throw err;
}

export const noteCommentList = defineQuery({
  name: 'notes.comment.list',
  input: zNoteCommentListInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<NoteCommentItem[]> => {
    if (ctx.actor.type !== 'user') return [];
    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.visibility !== 'org' || note.deleted_at !== null) {
      return [];
    }
    const rows = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select([
        'id',
        'note_id',
        'parent_comment_id',
        'author_user_id',
        'section_heading',
        'body',
        'mentioned_user_ids',
        'resolved_at',
        'resolved_by',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('note_id', '=', note.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(NOTE_COMMENTS_LIST_LIMIT)
      .execute();

    if (rows.length === 0) return [];

    const userIds: string[] = [];
    for (const r of rows) {
      userIds.push(r.author_user_id);
      if (r.resolved_by !== null) userIds.push(r.resolved_by);
      for (const m of r.mentioned_user_ids) userIds.push(m);
    }
    const names = await loadCommentUserNames(ctx.trx, userIds);

    return rows.map((r) => ({
      id: r.id,
      noteId: r.note_id,
      parentCommentId: r.parent_comment_id,
      authorUserId: r.author_user_id,
      authorName: names.get(r.author_user_id) ?? null,
      sectionHeading: r.section_heading,
      body: r.body,
      mentionedUserIds: [...r.mentioned_user_ids],
      mentionedUsers: r.mentioned_user_ids.map((uid) => ({
        userId: uid,
        name: names.get(uid) ?? null,
      })),
      resolvedAt: r.resolved_at === null ? null : new Date(r.resolved_at).toISOString(),
      resolvedBy: r.resolved_by,
      resolvedByName: r.resolved_by === null ? null : (names.get(r.resolved_by) ?? null),
      createdAt: new Date(r.created_at).toISOString(),
      updatedAt: new Date(r.updated_at).toISOString(),
    }));
  },
});

export const noteCommentCreate = defineCommand({
  name: 'notes.comment.create',
  input: zNoteCommentCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.note', id: input.noteId }),
  handler: async (ctx, input): Promise<NoteCommentCreated> => {
    const userId = requireHumanUser(ctx);
    await requireWholeOrg(ctx.trx);
    await lockNotesEraseShared(ctx);
    await lockNote(ctx, input.noteId, true);

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.noteId)
      .executeTakeFirst();
    if (!note) {
      throw new DomainError('NOTE_NOT_FOUND', 404, 'Không tìm thấy ghi chú này');
    }
    if (note.visibility !== 'org' || note.deleted_at !== null) {
      throw new DomainError('NOTE_COMMENT_ORG_ONLY', 422, 'Chỉ ghi chú dùng chung chưa xóa mới hỗ trợ bình luận');
    }

    const parentCommentId = input.parentCommentId ?? null;
    if (parentCommentId !== null) {
      const parent = await ctx.trx
        .selectFrom('ludy_notes.note_comment')
        .select(['id', 'note_id', 'parent_comment_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', parentCommentId)
        .executeTakeFirst();
      if (!parent) {
        throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận gốc này');
      }
      if (parent.note_id !== note.id) {
        throw new DomainError('NOTE_COMMENT_PARENT_MISMATCH', 422, 'Bình luận gốc không thuộc ghi chú này');
      }
      if (parent.parent_comment_id !== null) {
        throw new DomainError('NOTE_COMMENT_MAX_DEPTH', 422, 'Chỉ hỗ trợ trả lời tối đa 1 cấp bình luận');
      }
    }

    const mentionedUserIds = await validateMentionedUserIds(ctx.trx, ctx.orgId, input.mentionedUserIds ?? []);
    const sectionHeading = normalizeSectionHeading(input.sectionHeading) ?? null;

    let inserted: { id: string; note_id: string; created_at: Date };
    try {
      inserted = await ctx.trx
        .insertInto('ludy_notes.note_comment')
        .values({
          org_id: ctx.orgId,
          note_id: note.id,
          parent_comment_id: parentCommentId,
          author_user_id: userId,
          section_heading: sectionHeading,
          body: input.body,
          mentioned_user_ids: mentionedUserIds,
          resolved_at: null,
          resolved_by: null,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'note_id', 'created_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowCommentConstraintError(err);
    }

    const hasSectionHeading = sectionHeading !== null;
    ctx.audit({
      commentId: inserted.id,
      noteId: note.id,
      isReply: parentCommentId !== null,
      mentionCount: mentionedUserIds.length,
      hasSectionHeading,
    });
    await ctx.emit('notes.comment.created', {
      commentId: inserted.id,
      noteId: note.id,
      parentCommentId,
      mentionedUserIds,
    });

    return {
      commentId: inserted.id,
      noteId: inserted.note_id,
      createdAt: new Date(inserted.created_at).toISOString(),
    };
  },
});

export const noteCommentUpdate = defineCommand({
  name: 'notes.comment.update',
  input: zNoteCommentUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.comment', id: input.commentId }),
  handler: async (ctx, input): Promise<NoteCommentUpdated> => {
    const userId = requireHumanUser(ctx);
    await requireWholeOrg(ctx.trx);

    const peek = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!peek) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    await lockNotesEraseShared(ctx);
    await lockNote(ctx, peek.note_id, true);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id', 'author_user_id', 'section_heading', 'mentioned_user_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.note_id)
      .executeTakeFirst();
    if (!note || note.visibility !== 'org' || note.deleted_at !== null) {
      throw new DomainError('NOTE_COMMENT_ORG_ONLY', 422, 'Chỉ bình luận trên ghi chú dùng chung chưa xóa mới sửa được');
    }

    if (existing.author_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả mới sửa được nội dung bình luận này');
    }

    const nextSectionHeading =
      input.sectionHeading !== undefined
        ? (normalizeSectionHeading(input.sectionHeading) ?? null)
        : existing.section_heading;
    const nextMentionedUserIds =
      input.mentionedUserIds !== undefined
        ? await validateMentionedUserIds(ctx.trx, ctx.orgId, input.mentionedUserIds)
        : existing.mentioned_user_ids;

    let updated: { id: string; updated_at: Date };
    try {
      updated = await ctx.trx
        .updateTable('ludy_notes.note_comment')
        .set({
          body: input.body,
          section_heading: nextSectionHeading,
          mentioned_user_ids: nextMentionedUserIds,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'updated_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowCommentConstraintError(err);
    }

    const hasSectionHeading = nextSectionHeading !== null;
    ctx.audit({
      commentId: updated.id,
      noteId: existing.note_id,
      mentionCount: nextMentionedUserIds.length,
      hasSectionHeading,
    });
    await ctx.emit('notes.comment.updated', {
      commentId: updated.id,
      noteId: existing.note_id,
    });

    return {
      commentId: updated.id,
      updatedAt: new Date(updated.updated_at).toISOString(),
    };
  },
});

export const noteCommentResolve = defineCommand({
  name: 'notes.comment.resolve',
  input: zNoteCommentResolve,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.comment', id: input.commentId }),
  handler: async (ctx, input): Promise<NoteCommentResolved> => {
    const userId = requireHumanUser(ctx);
    await requireWholeOrg(ctx.trx);

    const peek = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!peek) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    await lockNotesEraseShared(ctx);
    await lockNote(ctx, peek.note_id, true);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id', 'author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility', 'deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.note_id)
      .executeTakeFirst();
    if (!note || note.visibility !== 'org' || note.deleted_at !== null) {
      throw new DomainError('NOTE_COMMENT_ORG_ONLY', 422, 'Chỉ bình luận trên ghi chú dùng chung chưa xóa mới đổi được trạng thái xử lý');
    }

    const canResolve =
      existing.author_user_id === userId ||
      note.author_user_id === userId ||
      ctx.role === 'owner' ||
      ctx.role === 'admin';
    if (!canResolve) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả bình luận, tác giả ghi chú hoặc quản trị viên mới đóng/mở lại bình luận');
    }

    let updated: { id: string; resolved_at: Date | null };
    try {
      updated = await ctx.trx
        .updateTable('ludy_notes.note_comment')
        .set({
          resolved_at: input.resolved ? ctx.now : null,
          resolved_by: input.resolved ? userId : null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'resolved_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      rethrowCommentConstraintError(err);
    }

    ctx.audit({
      commentId: updated.id,
      noteId: existing.note_id,
      resolved: input.resolved,
    });
    await ctx.emit('notes.comment.resolved', {
      commentId: updated.id,
      noteId: existing.note_id,
      resolved: input.resolved,
    });

    return {
      commentId: updated.id,
      resolved: input.resolved,
      resolvedAt: updated.resolved_at === null ? null : new Date(updated.resolved_at).toISOString(),
    };
  },
});

export const noteCommentDelete = defineCommand({
  name: 'notes.comment.delete',
  input: zNoteCommentDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  target: (input) => ({ type: 'notes.comment', id: input.commentId }),
  handler: async (ctx, input): Promise<NoteCommentDeleted> => {
    const userId = requireHumanUser(ctx);
    await requireWholeOrg(ctx.trx);

    const peek = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!peek) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    await lockNotesEraseShared(ctx);
    await lockNote(ctx, peek.note_id, true);

    const existing = await ctx.trx
      .selectFrom('ludy_notes.note_comment')
      .select(['id', 'note_id', 'author_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commentId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    const note = await ctx.trx
      .selectFrom('ludy_notes.note')
      .select(['id', 'author_user_id', 'visibility'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.note_id)
      .executeTakeFirst();
    if (!note || note.visibility !== 'org') {
      throw new DomainError('NOTE_COMMENT_NOT_FOUND', 404, 'Không tìm thấy bình luận này');
    }

    const canDelete =
      existing.author_user_id === userId ||
      note.author_user_id === userId ||
      ctx.role === 'owner' ||
      ctx.role === 'admin';
    if (!canDelete) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác giả bình luận, tác giả ghi chú hoặc quản trị viên mới xóa được bình luận này');
    }

    await ctx.trx
      .deleteFrom('ludy_notes.note_comment')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      commentId: existing.id,
      noteId: existing.note_id,
    });
    await ctx.emit('notes.comment.deleted', {
      commentId: existing.id,
      noteId: existing.note_id,
    });

    return {
      commentId: existing.id,
      deleted: true as const,
    };
  },
});

export const commentCommands = [
  noteCommentCreate,
  noteCommentUpdate,
  noteCommentResolve,
  noteCommentDelete,
] as const;

export const commentQueries = [noteCommentList] as const;
